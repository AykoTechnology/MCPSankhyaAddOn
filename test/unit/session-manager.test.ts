import { describe, expect, it, vi } from "vitest";
import { SessionManager } from "../../src/sankhya/session-manager.js";

function make(maxAge = 1000) {
  let n = 0;
  let clock = 0;
  const login = vi.fn(async () => {
    await Promise.resolve();
    return `s${String(++n)}`;
  });
  const logout = vi.fn(() => Promise.resolve());
  const mgr = new SessionManager({ login, logout }, maxAge, () => clock);
  return { mgr, login, logout, tick: (ms: number) => (clock += ms) };
}

describe("SessionManager", () => {
  it("shares one login between concurrent callers (single-flight)", async () => {
    const { mgr, login } = make();
    const ids = await Promise.all([mgr.get(), mgr.get(), mgr.get()]);
    expect(new Set(ids)).toEqual(new Set(["s1"]));
    expect(login).toHaveBeenCalledTimes(1);
  });

  it("reuses a fresh session and renews an old one", async () => {
    const { mgr, login, tick } = make(1000);
    await mgr.get();
    tick(500);
    await mgr.get();
    expect(login).toHaveBeenCalledTimes(1);
    tick(600);
    expect(await mgr.get()).toBe("s2");
  });

  it("invalidate only drops the matching session", async () => {
    const { mgr, login } = make();
    const first = await mgr.get();
    mgr.invalidate("stale-id");
    expect(await mgr.get()).toBe(first);
    mgr.invalidate(first);
    expect(await mgr.get()).toBe("s2");
    expect(login).toHaveBeenCalledTimes(2);
  });

  it("recovers after a failed login", async () => {
    const login = vi.fn().mockRejectedValueOnce(new Error("down")).mockResolvedValueOnce("ok");
    const mgr = new SessionManager({ login, logout: () => Promise.resolve() }, 1000);
    await expect(mgr.get()).rejects.toThrow("down");
    expect(await mgr.get()).toBe("ok");
  });

  it("logs out on close and swallows logout errors", async () => {
    const { mgr, logout } = make();
    const id = await mgr.get();
    await mgr.close();
    expect(logout).toHaveBeenCalledWith(id);
    await expect(mgr.close()).resolves.toBeUndefined();
  });
});
