export function mentionsEmployee(body: string, employeeId: string, displayName?: string): boolean {
  const text = body.toLowerCase();
  const matches = (token: string) => {
    const escaped = token.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(
      `(?:^|[^\\p{L}\\p{M}\\p{N}_-])${escaped}(?![\\p{L}\\p{M}\\p{N}_-])`,
      "u",
    ).test(text);
  };
  const name = displayName?.trim();
  return Boolean(
    (employeeId && matches(employeeId)) || (name && name.length >= 2 && matches(`@${name}`)),
  );
}
