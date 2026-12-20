import type { Attachment } from "svelte/attachments";

/** Strips single and double quotes from pasted text, e.g. paths copied via "Copy as Path". */
export const cleanPaste: Attachment<HTMLInputElement> = (node) => {
  const handler = (event: ClipboardEvent) => {
    const pastedText = event.clipboardData?.getData("text");
    if (pastedText) {
      node.value = pastedText.replace(/['"]/g, "");
      node.dispatchEvent(new Event("input", { bubbles: true }));
      event.preventDefault();
    }
  };

  node.addEventListener("paste", handler);
  return () => node.removeEventListener("paste", handler);
};
