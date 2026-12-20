// Shared CLI text helpers.

export function truncationLine(total: number, shown: number, hint: string): string | null {
  if (shown >= total) return null;
  return `… ${total - shown} more; use ${hint}`;
}
