export const encodeSymbol = (symbol: string) => encodeURIComponent(symbol).replace(/%20/g, "+")
  .replace(/[!'()*]/g, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);

export const orderPayload = (fields: Record<string, unknown>, sessionKey: string) =>
  `jData=${JSON.stringify(fields)}&jKey=${sessionKey}`;
