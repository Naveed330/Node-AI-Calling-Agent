function parseCallOptions(body) {
  const options = {};
  for (const [field, maxLength] of [["prompt", 4000], ["greeting", 500]]) {
    const value = body?.[field];
    if (value === undefined) continue;
    if (typeof value !== "string") {
      throw new Error(`${field} must be a string.`);
    }
    const trimmed = value.trim();
    if (trimmed.length > maxLength) {
      throw new Error(`${field} must be at most ${maxLength} characters.`);
    }
    if (trimmed) options[field] = trimmed;
  }
  return options;
}

module.exports = parseCallOptions;
