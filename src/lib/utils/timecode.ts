/**
 * Reads a time as people type it, in seconds; null if it is none. With colons: `1:30`, `00:01:30`, `1:02:45.5`.
 * Digits alone are read from the right like on a microwave: `45` is 45 s, `130` is 1:30, `10245` is 1:02:45.
 * Fractions of a second may follow a point or a comma.
 */
export function parseTimecode(text: string): number | null {
  const match = /^(\d+(?::\d{1,2}){0,2})(?:[.,](\d+))?$/.exec(text.trim());
  if (!match) return null;
  let parts = match[1].split(":");
  if (parts.length === 1 && parts[0].length > 2) {
    const digits = parts[0];
    parts = [digits.slice(0, -4), digits.slice(-4, -2), digits.slice(-2)].filter((part) => part !== "");
  }
  const numbers = parts.map(Number);
  // only the first part may exceed 59: `90` is 1:30 and `75:00` is 1:15:00, but `1:75` is a typo
  if (numbers.slice(1).some((n) => n > 59)) return null;
  const whole = numbers.reduce((total, n) => total * 60 + n, 0);
  return whole + Number(`0.${match[2] ?? "0"}`);
}

/** Two digits, as in `01:05` */
export const pad = (n: number) => String(n).padStart(2, "0");

/** Whole seconds as hours, minutes and seconds */
export function splitSeconds(seconds: number): [hours: number, minutes: number, seconds: number] {
  return [Math.floor(seconds / 3600), Math.floor((seconds % 3600) / 60), seconds % 60];
}

/** `H:MM:SS`, with up to two decimals (enough to tell frames apart) where there are any. */
export function formatTimecode(seconds: number): string {
  const hundredths = Math.max(0, Math.round(seconds * 100));
  const [h, m, s] = splitSeconds(Math.floor(hundredths / 100));
  const fraction = pad(hundredths % 100).replace(/0+$/, "");
  const clock = `${h}:${pad(m)}:${pad(s)}`;
  return fraction ? `${clock}.${fraction}` : clock;
}
