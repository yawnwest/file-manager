export type CutterKey =
  { type: "addSegment" | "setStart" | "setEnd" | "togglePlay" } | { type: "seek"; by: number } | { type: "ignore" };

/** Id of the video's path field, where every key is text */
export const VIDEO_FIELD_ID = "cut-video";

type KeyInput = Pick<KeyboardEvent, "key" | "shiftKey" | "metaKey" | "ctrlKey" | "altKey" | "repeat" | "target">;

/**
 * What a key press does in the cutter; null leaves it to the page. "ignore" does nothing, but must not reach the page
 * either (a held I would otherwise type into a time field).
 */
export function cutterKey(event: KeyInput, playable: boolean): CutterKey | null {
  if (event.metaKey || event.ctrlKey || event.altKey) return null;
  const target = event.target instanceof Element ? event.target : null;
  if (target?.id === VIDEO_FIELD_ID) return null;

  // letters are never part of a time, so these work in the time fields too
  const key = event.key.toLowerCase();
  if (key === "n" || (playable && (key === "i" || key === "o"))) {
    if (event.repeat) return { type: "ignore" };
    return { type: key === "n" ? "addSegment" : key === "i" ? "setStart" : "setEnd" };
  }

  if (!playable || target?.closest("input, button, video")) return null;
  if (key === " ") return { type: "togglePlay" };
  const size = event.shiftKey ? 10 : 1;
  if (key === "arrowright") return { type: "seek", by: size };
  if (key === "arrowleft") return { type: "seek", by: -size };
  return null;
}
