export const SITE_URL = "https://obscurify.ai/?utm_source=mcp";

export class ObscurifyError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

export function explainStatus(status: number, body: string): string {
  let detail = body.trim();
  try {
    const j = JSON.parse(body);
    detail = j?.error?.message ?? j?.error ?? j?.message ?? detail;
    if (typeof detail !== "string") detail = JSON.stringify(detail);
  } catch {
    /* plain text */
  }
  detail = detail.slice(0, 500);
  switch (status) {
    case 401:
      return `Obscurify.ai rejected the API key (401). Check OBSCURIFY_API_KEY; keys look like sk-obs1_... ${detail}`;
    case 402:
      return `No balance to spend (402). Add credit to the account at ${SITE_URL} or with \`fund\`. ${detail}`;
    case 403:
      return (
        `This model isn't on the account's plan (403): frontier models need Basic or higher, uncensored models need Pro or higher. ` +
        `Pick another model (list_models shows the plan each one needs) or see https://obscurify.ai/pricing. ${detail}`
      );
    case 404:
      return `Not found (404). If this was a model ID, check it with list_models. ${detail}`;
    case 429:
      return `Rate or usage limit reached (429). ${detail}`;
    default:
      return `Obscurify.ai returned HTTP ${status}. ${detail}`;
  }
}
