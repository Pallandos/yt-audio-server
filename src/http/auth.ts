import { timingSafeEqual } from 'node:crypto';

export function isAuthorized(
  token: string | undefined,
  authorizationHeader: string | undefined,
  queryToken: string | undefined,
): boolean {
  if (!token) return true;

  const candidates: string[] = [];
  if (authorizationHeader?.toLowerCase().startsWith('bearer ')) {
    candidates.push(authorizationHeader.slice(7).trim());
  }
  if (queryToken) candidates.push(queryToken);

  const expected = Buffer.from(token);
  return candidates.some((candidate) => {
    const actual = Buffer.from(candidate);
    return (
      actual.length === expected.length && timingSafeEqual(actual, expected)
    );
  });
}
