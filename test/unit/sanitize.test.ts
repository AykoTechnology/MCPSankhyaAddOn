import { describe, expect, it } from "vitest";
import { cleanText, stripBlocked, toFlag, toInt } from "../../src/data/sanitize.js";

describe("sanitize", () => {
  it("removes restricted keys at any depth, including inside arrays", () => {
    const out = stripBlocked({
      NOME: "a",
      SENHA: "x",
      children: [{ token_acesso: "t", ok: 1, deep: { SALARIO: 1, BIOMETRIA: "b", keep: true } }],
      Interno: "i",
    });
    expect(out).toEqual({ NOME: "a", children: [{ ok: 1, deep: { keep: true } }] });
  });

  it("cleans and caps free text", () => {
    expect(cleanText("a\u0000b\nc")).toBe("a b c");
    expect(cleanText("x".repeat(600))?.length).toBe(501);
    expect(cleanText("   ")).toBeNull();
    expect(cleanText(5)).toBeNull();
  });

  it("converts flags and ints", () => {
    expect(toFlag("S")).toBe(true);
    expect(toFlag("N")).toBe(false);
    expect(toFlag("?")).toBeNull();
    expect(toInt("12")).toBe(12);
    expect(toInt("1.5")).toBeNull();
  });
});
