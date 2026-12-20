import type { Attachment } from "svelte/attachments";

/**
 * Removes one pair of matching quotes around the whole text, as added by e.g. Windows "Copy as path".
 * Quotes inside a path (`Bob's Photos`) are part of the name and stay.
 */
export function unquote(text: string): string {
  const trimmed = text.trim();
  const quote = trimmed[0];
  if (trimmed.length >= 2 && (quote === '"' || quote === "'") && trimmed.endsWith(quote)) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/** Pastes paths without surrounding quotes, at the cursor (replacing the selection) like a normal paste. */
export const cleanPaste: Attachment<HTMLInputElement> = (node) => {
  const handler = (event: ClipboardEvent) => {
    const pastedText = event.clipboardData?.getData("text");
    if (pastedText) {
      const start = node.selectionStart ?? node.value.length;
      const end = node.selectionEnd ?? start;
      node.setRangeText(unquote(pastedText), start, end, "end");
      node.dispatchEvent(new Event("input", { bubbles: true }));
      event.preventDefault();
    }
  };

  node.addEventListener("paste", handler);
  return () => node.removeEventListener("paste", handler);
};
