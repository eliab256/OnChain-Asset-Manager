import createFetchClient, { type Middleware } from "openapi-fetch";
import createQueryHooks from "openapi-react-query";
import { apiErrorFromResponse, unreachableError } from "./errors";
import type { paths } from "./schema.generated";

/** Base URL of @oam/api, without the /v1 prefix. */
export const API_URL = (import.meta.env.VITE_API_URL || "http://localhost:3001").replace(/\/+$/, "");

// Every failure becomes an ApiError: callers and TanStack Query see one error type.
const errors: Middleware = {
  async onResponse({ response }) {
    if (!response.ok) throw await apiErrorFromResponse(response);
    return undefined;
  },
  onError({ error }) {
    return error instanceof Error && error.name === "ApiError" ? error : unreachableError(error);
  },
};

/** Typed fetch client: paths, parameters and bodies come from apps/api/openapi.json. */
export const apiClient = createFetchClient<paths>({
  baseUrl: API_URL,
  // The session cookie (__Host-oam_session) goes with every request; the API allows it only from FRONTEND_ORIGIN.
  credentials: "include",
});
apiClient.use(errors);

/**
 * TanStack Query hooks over the same client: `api.useQuery("get", "/v1/{chainId}/indexes", { params })`.
 * The query key is [method, path, params], so the chain id in the path keeps the chains' caches apart.
 */
export const api = createQueryHooks(apiClient);
