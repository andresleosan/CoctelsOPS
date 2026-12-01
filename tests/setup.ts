import "@testing-library/jest-dom/vitest";
import { vi } from "vitest";

vi.mock("server-only", () => ({}));

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(String(key)) ?? null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(String(key));
    },
    setItem(key: string, value: string) {
      store.set(String(key), String(value));
    },
  };
}

function ensureWorkingStorage(name: "localStorage" | "sessionStorage"): void {
  if (typeof window === "undefined") return;

  let isWorking = false;
  try {
    const existing = window[name];
    isWorking =
      Boolean(existing) &&
      typeof existing.getItem === "function" &&
      typeof existing.setItem === "function" &&
      typeof existing.removeItem === "function" &&
      typeof existing.clear === "function";
  } catch {
    isWorking = false;
  }

  if (isWorking) return;

  const memoryStorage = createMemoryStorage();
  Object.defineProperty(window, name, {
    value: memoryStorage,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, name, {
    value: memoryStorage,
    configurable: true,
    writable: true,
  });
}

ensureWorkingStorage("localStorage");
ensureWorkingStorage("sessionStorage");
