// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanPaste } from "./paste-handlers";

describe("cleanPaste", () => {
  let cleanup: (() => void) | void;

  afterEach(() => {
    if (cleanup) cleanup();
  });

  function field(value = "", selection: [number, number] = [value.length, value.length]) {
    const input = document.createElement("input");
    input.value = value;
    input.setSelectionRange(...selection);
    cleanup = cleanPaste(input);
    return input;
  }

  function paste(input: HTMLInputElement, text: string) {
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { getData: () => text } });
    input.dispatchEvent(event);
  }

  it("strips the quotes around a path copied with Copy as Path", () => {
    const input = field();
    paste(input, '"C:\\Users\\me\\Photos"');
    expect(input.value).toBe("C:\\Users\\me\\Photos");
  });

  it("strips single quotes around a path", () => {
    const input = field();
    paste(input, "'/Users/me/Photos'");
    expect(input.value).toBe("/Users/me/Photos");
  });

  it("keeps quotes that are part of the path", () => {
    const input = field();
    paste(input, "/Users/me/Bob's Photos");
    expect(input.value).toBe("/Users/me/Bob's Photos");
  });

  it("keeps quotes inside a quoted path", () => {
    const input = field();
    paste(input, '"/Users/me/Bob\'s Photos"');
    expect(input.value).toBe("/Users/me/Bob's Photos");
  });

  it("inserts at the cursor instead of replacing the field", () => {
    const input = field("/Users/me/");
    paste(input, "Photos");
    expect(input.value).toBe("/Users/me/Photos");
  });

  it("replaces only the selected text", () => {
    const input = field("/Users/me/Videos/2024", [10, 16]);
    paste(input, "Photos");
    expect(input.value).toBe("/Users/me/Photos/2024");
  });

  it("notifies bindings with an input event", () => {
    const input = field();
    let seen = "";
    input.addEventListener("input", () => (seen = input.value));
    paste(input, "/x");
    expect(seen).toBe("/x");
  });
});
