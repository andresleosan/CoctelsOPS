import { createHash } from "node:crypto";
import { expect, test } from "@playwright/test";

import {
  cleanupE2EArtifacts,
  getE2EEnvironment,
  loginAdmin,
  loginUser,
  logoutAdmin,
  logoutStore,
  newE2ECleanupState,
  setupEmulatorRouteMocks,
} from "./e2e-helpers";

const {
  adminEmail,
  adminPassword,
  baseURL,
  customerEmail,
  customerPassword,
  localNavigationTimeout,
} = getE2EEnvironment();

const CART_STORAGE_KEY = "coctels_ops_cart";
const SERVICE_STORAGE_KEYS = [
  "coctels_ops_service_mesa",
  "coctels_ops_service_type",
  "coctels_ops_service_negocio_id",
  "coctels_ops_service_tenant_slug",
  "coctels_ops_service_store_name",
] as const;

function computeWompiTestChecksum(input: {
  transactionId: string;
  status: string;
  amountInCents: number;
  timestamp: number;
  eventsSecret: string;
}): string {
  const concatenated = `${input.transactionId}${input.status}${input.amountInCents}${input.timestamp}${input.eventsSecret}`;
  return createHash("sha256").update(concatenated, "utf8").digest("hex");
}

test.describe("Fase 12: Pagos online, horarios/pausa, pantalla de turnos y onboarding SaaS", () => {
  test.use({ baseURL });

  test.beforeEach(async ({ page }) => {
    await setupEmulatorRouteMocks(page);
  });

  test("Pago online firmado Wompi en /checkout, webhook HMAC y confirmación en /order-status/[id] (TASK-37)", async ({
    page,
  }) => {
    test.setTimeout(150_000);
    test.skip(
      !customerEmail || !customerPassword,
      "Requiere credenciales E2E de cliente.",
    );

    const cleanup = newE2ECleanupState();

    try {
      const gatewaysRes = await page.request.get("/api/payments/checkout-session");
      expect(gatewaysRes.status()).toBe(200);
      const gatewaysBody = (await gatewaysRes.json()) as {
        gateways?: Array<{ provider: string; mode: string }>;
      };
      const serializedGateways = JSON.stringify(gatewaysBody);
      expect(serializedGateways).not.toContain("WOMPI_INTEGRITY_SECRET");
      expect(serializedGateways).not.toContain("test_integrity_");

      const hasWompi = Boolean(
        gatewaysBody.gateways?.some((gateway) => gateway.provider === "wompi"),
      );
      test.skip(!hasWompi, "Requiere pasarela Wompi sandbox configurada en servidor.");

      // Interceptar redirección externa a checkout.wompi.co sin salir de localhost
      await page.route("https://checkout.wompi.co/**", async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "text/html",
          body: "<!doctype html><html><head><title>Wompi Sandbox Mock</title></head><body><h1>Wompi Checkout Simulado</h1></body></html>",
        });
      });

      await loginUser(page, customerEmail!, customerPassword!, "/cuenta");
      await page.evaluate(
        ({ cartKey, serviceKeys }) => {
          for (const key of serviceKeys) {
            sessionStorage.removeItem(key);
          }
          localStorage.setItem(
            cartKey,
            JSON.stringify([
              {
                id: "1::size:16 oz::flavors:Fresa::addons:",
                productId: "1",
                name: "Fresa Salvaje",
                price: 15000,
                quantity: 1,
                image: "",
                customization: { size: "16 oz", flavors: ["Fresa"], addOns: [] },
              },
            ]),
          );
        },
        { cartKey: CART_STORAGE_KEY, serviceKeys: SERVICE_STORAGE_KEYS },
      );

      await page.goto("/checkout");
      await expect(page.getByRole("heading", { name: "Finalizar Pedido" })).toBeVisible({
        timeout: localNavigationTimeout,
      });

      await page.getByRole("button", { name: /En Barra/i }).click();
      await page.getByLabel("Nombre Completo").fill("Cliente Wompi E2E");
      await page.getByLabel("Teléfono de Contacto").fill("3004445566");

      const onlineOption = page.getByTestId("checkout-payment-online-option");
      await expect(onlineOption).toBeVisible({ timeout: localNavigationTimeout });
      await onlineOption.click();

      await expect(page.getByTestId("checkout-online-gateway-panel")).toBeVisible();
      await page.getByTestId("checkout-gateway-wompi").click();

      const orderPromise = page.waitForResponse(
        (response) => {
          const url = new URL(response.url());
          return url.pathname === "/api/pedidos" && response.request().method() === "POST";
        },
        { timeout: 30_000 },
      );
      const sessionPromise = page.waitForResponse(
        (response) => {
          const url = new URL(response.url());
          return (
            url.pathname === "/api/payments/checkout-session" &&
            response.request().method() === "POST"
          );
        },
        { timeout: 30_000 },
      );

      await page.getByRole("button", { name: /PAGAR CON WOMPI/i }).click();

      const orderResponse = await orderPromise;
      expect(orderResponse.status()).toBe(201);
      const orderBody = (await orderResponse.json()) as {
        order?: { id?: string; total?: number };
      };
      const orderId = orderBody.order?.id;
      if (!orderId) throw new Error("No se obtuvo el ID del pedido para pago online.");
      cleanup.orderIds.push(orderId);
      expect(orderBody.order?.total).toBe(15000);

      const sessionResponse = await sessionPromise;
      expect(sessionResponse.status()).toBe(201);
      const sessionBody = (await sessionResponse.json()) as {
        session?: {
          provider?: string;
          mode?: string;
          reference?: string;
          amountCop?: number;
          amountInCents?: number;
          integritySignature?: string;
          redirectUrl?: string;
          checkoutUrl?: string;
        };
      };
      const session = sessionBody.session;
      expect(session?.provider).toBe("wompi");
      expect(session?.mode).toBe("test");
      expect(session?.reference).toBe(`COCTELS:${orderId}`);
      expect(session?.amountCop).toBe(15000);
      expect(session?.amountInCents).toBe(1500000);
      expect(session?.integritySignature).toMatch(/^[a-f0-9]{64}$/);
      expect(session?.checkoutUrl).toContain("https://checkout.wompi.co/p/?");

      await expect(page).toHaveURL(/^https:\/\/checkout\.wompi\.co\/p\//, {
        timeout: localNavigationTimeout,
      });

      // Webhook con firma inválida debe fallar cerrado (401 o 503)
      const invalidWebhook = await page.request.post(`${baseURL}/api/webhooks/payments?provider=wompi`, {
        data: {
          event: "transaction.updated",
          timestamp: Math.floor(Date.now() / 1000),
          data: {
            transaction: {
              id: `tx-invalid-${orderId}`,
              reference: `COCTELS:${orderId}`,
              status: "APPROVED",
              amount_in_cents: 1500000,
              currency: "COP",
            },
          },
          signature: {
            properties: ["transaction.id", "transaction.status", "transaction.amount_in_cents"],
            checksum: "0".repeat(64),
          },
        },
      });
      expect([401, 503]).toContain(invalidWebhook.status());

      // Si tenemos WOMPI_EVENTS_SECRET en entorno local, simular confirmación HMAC real
      const eventsSecret = process.env.WOMPI_EVENTS_SECRET?.trim();
      if (eventsSecret) {
        const txId = `tx-e2e-${Date.now()}`;
        const timestamp = Math.floor(Date.now() / 1000);
        const checksum = computeWompiTestChecksum({
          transactionId: txId,
          status: "APPROVED",
          amountInCents: 1500000,
          timestamp,
          eventsSecret,
        });

        const validWebhook = await page.request.post(
          `${baseURL}/api/webhooks/payments?provider=wompi`,
          {
            data: {
              event: "transaction.updated",
              timestamp,
              data: {
                transaction: {
                  id: txId,
                  reference: `COCTELS:${orderId}`,
                  status: "APPROVED",
                  amount_in_cents: 1500000,
                  currency: "COP",
                  payment_method_type: "NEQUI",
                },
              },
              signature: {
                properties: [
                  "transaction.id",
                  "transaction.status",
                  "transaction.amount_in_cents",
                ],
                checksum,
              },
            },
          },
        );
        expect(validWebhook.status()).toBe(200);
        const webhookJson = (await validWebhook.json()) as {
          ok?: boolean;
          outcome?: string;
          paymentVerificationStatus?: string;
        };
        expect(webhookJson.ok).toBe(true);
        expect(webhookJson.outcome).toBe("processed");
        expect(webhookJson.paymentVerificationStatus).toBe("verificado");

        const returnUrl = new URL(session!.redirectUrl!);
        await page.goto(`${baseURL}${returnUrl.pathname}${returnUrl.search}`);
        await expect(page.getByTestId("gateway-return-verified")).toBeVisible({
          timeout: localNavigationTimeout,
        });
        await expect(page.getByTestId("gateway-return-verified")).toContainText(
          "¡Pago confirmado por Wompi!",
        );
      } else {
        await page.goto(
          `${baseURL}/order-status/${encodeURIComponent(orderId)}?paymentReturn=1&provider=wompi`,
        );
        await expect(page.getByTestId("online-payment-gateway-card")).toBeVisible({
          timeout: localNavigationTimeout,
        });
      }
    } finally {
      await cleanupE2EArtifacts(cleanup);
    }
  });

  test("Pausa de emergencia 'Barra Saturada' en barra y pedido programado en /checkout (TASK-38)", async ({
    page,
  }) => {
    test.setTimeout(150_000);
    test.skip(
      !customerEmail || !customerPassword || !adminEmail || !adminPassword,
      "Requiere credenciales E2E de cliente y administrador.",
    );

    const cleanup = newE2ECleanupState();
    let adminAuthHeader: string | undefined;

    try {
      await loginAdmin(page, adminEmail!, adminPassword!);

      const ordersGetPromise = page.waitForResponse(
        (response) => {
          const url = new URL(response.url());
          return (
            url.pathname === "/api/pedidos" && response.request().method() === "GET"
          );
        },
        { timeout: 30_000 },
      );

      await page.goto("/admin/pedidos");
      const ordersGetResponse = await ordersGetPromise;
      adminAuthHeader = ordersGetResponse.request().headers()["authorization"];

      const pauseBar = page.getByTestId("emergency-pause-bar-control");
      await expect(pauseBar).toBeVisible({ timeout: localNavigationTimeout });

      const pausePatchPromise = page.waitForResponse(
        (response) => {
          const url = new URL(response.url());
          return (
            url.pathname === "/api/admin/configuration" && response.request().method() === "PATCH"
          );
        },
        { timeout: 30_000 },
      );

      await page.getByTestId("btn-pause-store-30m").click();
      expect((await pausePatchPromise).status()).toBe(200);
      await expect(pauseBar).toContainText("Barra saturada: pedidos inmediatos pausados");

      await logoutAdmin(page);

      // En /menu el banner público debe reflejar la pausa activa
      await page.goto("/menu");
      const menuBanner = page.getByTestId("store-availability-banner");
      await expect(menuBanner).toBeVisible({ timeout: localNavigationTimeout });
      await expect(menuBanner).toHaveAttribute("data-status", "paused");

      // Cliente programa pedido en /checkout porque el despacho inmediato está bloqueado
      await loginUser(page, customerEmail!, customerPassword!, "/cuenta");
      await page.evaluate(
        ({ cartKey, serviceKeys }) => {
          for (const key of serviceKeys) {
            sessionStorage.removeItem(key);
          }
          localStorage.setItem(
            cartKey,
            JSON.stringify([
              {
                id: "1::size:16 oz::flavors:Fresa::addons:",
                productId: "1",
                name: "Fresa Salvaje",
                price: 15000,
                quantity: 1,
                image: "",
                customization: { size: "16 oz", flavors: ["Fresa"], addOns: [] },
              },
            ]),
          );
        },
        { cartKey: CART_STORAGE_KEY, serviceKeys: SERVICE_STORAGE_KEYS },
      );

      await page.goto("/checkout");
      await expect(page.getByTestId("checkout-unavailable-alert")).toBeVisible({
        timeout: localNavigationTimeout,
      });
      await expect(page.getByTestId("checkout-fulfillment-now")).toBeDisabled();
      await expect(page.getByTestId("checkout-fulfillment-scheduled")).toHaveAttribute(
        "aria-pressed",
        "true",
      );

      await page.getByRole("button", { name: /En Barra/i }).click();
      await page.getByLabel("Nombre Completo").fill("Cliente Programado E2E");
      await page.getByLabel("Teléfono de Contacto").fill("3009991122");

      const orderPromise = page.waitForResponse(
        (response) => {
          const url = new URL(response.url());
          return url.pathname === "/api/pedidos" && response.request().method() === "POST";
        },
        { timeout: 30_000 },
      );

      await page.getByRole("button", { name: "CONFIRMAR PEDIDO" }).click();
      const orderResponse = await orderPromise;
      expect(orderResponse.status()).toBe(201);

      const orderBody = (await orderResponse.json()) as {
        order?: { id?: string; fulfillmentMode?: string; scheduledFor?: string };
      };
      const orderId = orderBody.order?.id;
      if (!orderId) throw new Error("No se obtuvo el ID del pedido programado.");
      cleanup.orderIds.push(orderId);
      expect(orderBody.order?.fulfillmentMode).toBe("scheduled");
      expect(Boolean(orderBody.order?.scheduledFor)).toBe(true);

      await expect(page).toHaveURL(new RegExp(`/order-status/${orderId}(?:$|[?#])`), {
        timeout: localNavigationTimeout,
      });
      await expect(page.getByText("Horario programado")).toBeVisible({
        timeout: localNavigationTimeout,
      });
      await logoutStore(page);
    } finally {
      if (adminAuthHeader) {
        try {
          await page.request.patch("/api/admin/configuration", {
            headers: {
              authorization: adminAuthHeader,
              "content-type": "application/json",
            },
            data: { active: false },
          });
        } catch {
          // Best-effort resume on emulator teardown
        }
      }
      await cleanupE2EArtifacts(cleanup);
    }
  });

  test("Pantalla pública de turnos /pantalla sin PII y Mapa Visual de Mesas en /admin/mesas (TASK-39)", async ({
    page,
  }) => {
    test.setTimeout(150_000);
    test.skip(!adminEmail || !adminPassword, "Requiere credenciales E2E de administrador.");

    const cleanup = newE2ECleanupState();

    try {
      await loginAdmin(page, adminEmail!, adminPassword!);

      const ordersGetPromise = page.waitForResponse(
        (response) => {
          const url = new URL(response.url());
          return url.pathname === "/api/pedidos" && response.request().method() === "GET";
        },
        { timeout: 30_000 },
      );

      await page.goto("/admin/pedidos");
      const ordersGetResponse = await ordersGetPromise;
      const adminAuthHeader = ordersGetResponse.request().headers()["authorization"];
      if (!adminAuthHeader) {
        throw new Error("No se capturó el header de autorización de administrador.");
      }

      // Crear pedido de retiro en barra con token admin y avanzarlo a 'preparando'
      const createRes = await page.request.post("/api/pedidos", {
        headers: {
          authorization: adminAuthHeader,
          "content-type": "application/json",
          "idempotency-key": `e2e-pantalla-${Date.now()}`,
        },
        data: {
          customerName: "Camila Turno E2E",
          phone: "3008887766",
          address: "Recoger en Barra - Consumo en local",
          serviceType: "pickup",
          paymentMethod: "efectivo",
          items: [
            {
              productId: "1",
              quantity: 1,
              customization: { size: "16 oz", flavors: ["Fresa"], addOns: [] },
            },
          ],
        },
      });
      expect(createRes.status()).toBe(201);
      const createBody = (await createRes.json()) as { order?: { id?: string } };
      const orderId = createBody.order?.id;
      if (!orderId) throw new Error("No se obtuvo el ID del pedido para /pantalla.");
      cleanup.orderIds.push(orderId);

      for (const nextStatus of ["confirmado", "preparando"] as const) {
        const patchRes = await page.request.patch(`/api/pedidos/${encodeURIComponent(orderId)}`, {
          headers: {
            authorization: adminAuthHeader,
            "content-type": "application/json",
          },
          data: { status: nextStatus },
        });
        expect(patchRes.status()).toBe(200);
      }

      // Verificar endpoint /api/pantalla sin PII y con Cache-Control: no-store
      const apiDisplayRes = await page.request.get("/api/pantalla");
      expect(apiDisplayRes.status()).toBe(200);
      expect(apiDisplayRes.headers()["cache-control"] ?? "").toContain("no-store");
      const apiDisplayText = await apiDisplayRes.text();
      expect(apiDisplayText).not.toContain("3008887766");
      expect(apiDisplayText).not.toContain("clienteUid");

      // Verificar vista pública /pantalla con turno en preparación y Opsy oculto
      await page.goto("/pantalla");
      await expect(page.getByTestId("bar-display-board")).toBeVisible({
        timeout: localNavigationTimeout,
      });
      await expect(page.getByRole("button", { name: "Abrir asistente Opsy Bot" })).toHaveCount(0);

      const preparingColumn = page.getByTestId("bar-display-preparing-column");
      await expect(preparingColumn.getByTestId(`display-preparing-${orderId}`)).toBeVisible({
        timeout: localNavigationTimeout,
      });
      await expect(preparingColumn.getByTestId(`display-preparing-${orderId}`)).toContainText(
        "Camila T.",
      );

      // Avanzar pedido a listo ('en_camino') y verificar transición en columna 'Listo para recoger'
      const readyPatchRes = await page.request.patch(`/api/pedidos/${encodeURIComponent(orderId)}`, {
        headers: {
          authorization: adminAuthHeader,
          "content-type": "application/json",
        },
        data: { status: "en_camino" },
      });
      expect(readyPatchRes.status()).toBe(200);

      await page.getByRole("button", { name: /Actualizar/i }).click();
      const readyColumn = page.getByTestId("bar-display-ready-column");
      await expect(readyColumn.getByTestId(`display-ready-${orderId}`)).toBeVisible({
        timeout: localNavigationTimeout,
      });
      await expect(readyColumn.getByTestId(`display-ready-${orderId}`)).toContainText(
        "¡LISTO EN BARRA!",
      );

      // Verificar Mapa Visual de Mesas en /admin/mesas (abrir Mesa 6 y liberarla)
      await page.goto("/admin/mesas");
      const tableMap = page.getByTestId("table-map-board");
      await expect(tableMap).toBeVisible({ timeout: localNavigationTimeout });

      const mesa6Slot = page.getByTestId("table-map-slot-mesa 6");
      await expect(mesa6Slot).toBeVisible({ timeout: localNavigationTimeout });

      const openMesaPromise = page.waitForResponse(
        (response) => {
          const url = new URL(response.url());
          return url.pathname === "/api/admin/mesas" && response.request().method() === "POST";
        },
        { timeout: 30_000 },
      );

      await mesa6Slot.getByRole("button", { name: /Abrir Mesa 6/i }).click();
      const openMesaRes = await openMesaPromise;
      expect(openMesaRes.status()).toBe(201);
      const openMesaBody = (await openMesaRes.json()) as { tab?: { id?: string } };
      if (openMesaBody.tab?.id) {
        cleanup.tabIds.push(openMesaBody.tab.id);
      }

      await expect(mesa6Slot).toContainText("Ocupada", { timeout: localNavigationTimeout });

      const cancelMesaPromise = page.waitForResponse(
        (response) => {
          const url = new URL(response.url());
          return url.pathname === "/api/admin/mesas" && response.request().method() === "POST";
        },
        { timeout: 30_000 },
      );
      await mesa6Slot.getByRole("button", { name: /Liberar/i }).click();
      expect((await cancelMesaPromise).status()).toBe(200);
      await expect(mesa6Slot).toContainText("Libre", { timeout: localNavigationTimeout });

      await logoutAdmin(page);
    } finally {
      await cleanupE2EArtifacts(cleanup);
    }
  });

  test("Onboarding SaaS en /admin/negocios, storefront /m/[slug] y Opsy Bot v2 'Sin licor' (TASK-40 & TASK-41)", async ({
    page,
  }) => {
    test.setTimeout(150_000);
    test.skip(!adminEmail || !adminPassword, "Requiere credenciales E2E de administrador.");

    const cleanup = newE2ECleanupState();
    const stamp = Date.now();
    const slug = `sede-e2e-${stamp}`;
    const storeName = `Coctels Sede ${stamp}`;
    const staffEmailNew = `staff-sede-${stamp}@local.test`;

    try {
      await loginAdmin(page, adminEmail!, adminPassword!);
      await page.goto("/admin/negocios");

      await expect(page.getByRole("heading", { name: "Locales y Onboarding" })).toBeVisible({
        timeout: localNavigationTimeout,
      });

      await page.locator("#negocio-name").fill(storeName);
      await page.locator("#negocio-slug").fill(slug);
      await page.locator("#negocio-description").fill("Sede de prueba E2E multi-tenant");
      await page.locator("#negocio-wa").fill("573001112244");

      const createNegocioPromise = page.waitForResponse(
        (response) => {
          const url = new URL(response.url());
          return url.pathname === "/api/admin/negocios" && response.request().method() === "POST";
        },
        { timeout: 30_000 },
      );

      await page.getByRole("button", { name: "Crear local" }).click();
      const createNegocioRes = await createNegocioPromise;
      expect(createNegocioRes.status()).toBe(201);

      const createNegocioBody = (await createNegocioRes.json()) as {
        id?: string;
        clonedCatalog?: { createdCount?: number };
      };
      const negocioId = createNegocioBody.id;
      if (!negocioId) throw new Error("No se obtuvo el ID del local creado.");
      cleanup.negocioIds.push(negocioId);
      expect(createNegocioBody.clonedCatalog?.createdCount).toBe(6);

      await expect(page.getByText(storeName).first()).toBeVisible({
        timeout: localNavigationTimeout,
      });

      // Asignar nuevo staff al local creado desde la pestaña 'Staff del local'
      await page.getByRole("tab", { name: /Staff del local/i }).click();
      await page.locator("#tenant-staff-email").fill(staffEmailNew);
      await page.locator("#tenant-staff-name").fill("Bartender Sede E2E");
      await page.locator("#tenant-staff-password").fill("E2eStaff#2026");

      const assignStaffPromise = page.waitForResponse(
        (response) => {
          const url = new URL(response.url());
          return (
            url.pathname === `/api/admin/negocios/${negocioId}/staff` &&
            response.request().method() === "POST"
          );
        },
        { timeout: 30_000 },
      );

      await page.getByRole("button", { name: /Asignar staff al local/i }).click();
      const assignStaffRes = await assignStaffPromise;
      expect(assignStaffRes.status()).toBe(201);
      cleanup.registrationEmails.push(staffEmailNew);
      cleanup.roleIds.push("tenant_barra_pedidos");

      const assignStaffBody = (await assignStaffRes.json()) as {
        createdAuthUser?: boolean;
        member?: { negocioId?: string; email?: string };
      };
      expect(assignStaffBody.createdAuthUser).toBe(true);
      expect(assignStaffBody.member?.negocioId).toBe(negocioId);

      await expect(page.getByText(staffEmailNew).first()).toBeVisible({
        timeout: localNavigationTimeout,
      });

      await logoutAdmin(page);

      // Visitar storefront /m/[slug] del nuevo local y probar Opsy Bot v2 con filtro 'Sin licor'
      await page.goto(`/m/${encodeURIComponent(slug)}`);
      await expect(page.getByRole("heading", { name: storeName })).toBeVisible({
        timeout: localNavigationTimeout,
      });
      await expect(page.getByText("Granizado Fresa Salvaje").first()).toBeVisible({
        timeout: localNavigationTimeout,
      });

      const launcher = page.getByRole("button", { name: "Abrir asistente Opsy Bot" });
      await expect(launcher).toBeVisible({ timeout: localNavigationTimeout });
      await launcher.click();

      const dialog = page.getByRole("dialog", { name: "Chat con Opsy Bot" });
      await expect(dialog).toBeVisible();

      const alcoholFreeChip = dialog.getByRole("button", { name: "Sin licor" });
      await alcoholFreeChip.click();
      await expect(alcoholFreeChip).toHaveAttribute("aria-pressed", "true");

      const capturedRequest: { body: Record<string, unknown> | null } = { body: null };
      const chatPromise = page.waitForResponse(
        (response) => {
          const url = new URL(response.url());
          if (url.pathname !== "/api/opsy/chat" || response.request().method() !== "POST") {
            return false;
          }
          try {
            capturedRequest.body = response.request().postDataJSON() as Record<string, unknown>;
          } catch {
            capturedRequest.body = null;
          }
          return true;
        },
        { timeout: 30_000 },
      );

      await dialog.getByRole("button", { name: "🍸 Cócteles sin alcohol" }).click();
      const chatRes = await chatPromise;
      expect(chatRes.status()).toBe(200);
      expect(capturedRequest.body?.tenantSlug).toBe(slug);
      expect(
        (capturedRequest.body?.preferences as { alcoholFree?: boolean } | undefined)?.alcoholFree,
      ).toBe(true);

      await expect(dialog.getByText("Recomendaciones de Opsy (toca para agregar al pedido):")).toBeVisible({
        timeout: localNavigationTimeout,
      });
    } finally {
      await cleanupE2EArtifacts(cleanup);
    }
  });
});
