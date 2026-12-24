export function digitsOnly(value) {
  return String(value ?? "").replace(/\D/g, "");
}

export function extractBearerToken(header = "") {
  return String(header).replace(/^Bearer\s+/i, "").trim();
}
