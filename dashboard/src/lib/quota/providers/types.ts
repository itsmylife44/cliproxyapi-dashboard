export interface AuthFile {
  auth_index: string | number;
  provider: string;
  id?: string;
  path?: string;
  type?: string;
  email?: string;
  name?: string;
  label?: string;
  disabled: boolean;
  status: string;
  /** Claims CLIProxyAPI decodes from a Codex auth file's stored id_token. */
  id_token?: { chatgpt_account_id?: string };
}

export interface AuthFilesResponse {
  files: AuthFile[];
}

export interface ApiCallResponse {
  status_code?: number;
  statusCode?: number;
  header?: Record<string, string[] | string>;
  headers?: Record<string, string[] | string>;
  body?: unknown;
}

export function parseApiCallBody(result: ApiCallResponse): unknown {
  if (typeof result.body === "string") {
    try {
      return JSON.parse(result.body);
    } catch {
      return result.body;
    }
  }
  return result.body;
}
