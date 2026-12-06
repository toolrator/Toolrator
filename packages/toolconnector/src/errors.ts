export interface StructuredError {
  error_code: string;
  reason?: string;
  required_step?: string;
}

export function createStructuredError(
  code: string,
  opts?: Partial<StructuredError>
): StructuredError {
  return {
    error_code: code,
    ...opts,
  };
}

export function formatErrorResponse(error: StructuredError): {
  content: [{ type: "text"; text: string }];
  isError: true;
} {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(error), // compact: errors are read by a model, indentation is ~20% extra tokens
      },
    ],
    isError: true,
  };
}

// "auth" in any spelling (AuthError, OAuthException, unauthorised), but not inside
// author, authority or authentic: "Invalid author field" is an input mistake.
const AUTH_WORD = /auth(?!or(?!i[sz])|entic(?:ity)?(?![a-z]))/;

export function classifyUpstreamError(
  statusCode: number,
  body: string,
  context?: { target?: string; code?: number }
): StructuredError {
  let parsedBody: any = null;
  try {
    parsedBody = JSON.parse(body);
  } catch {
    // not JSON
  }

  const rawMessage = parsedBody?.error?.message || parsedBody?.error || body || "";
  const message = rawMessage.toLowerCase();
  const code = parsedBody?.error?.code ?? context?.code;

  if (
    statusCode === 401 ||
    code === -32001 ||
    AUTH_WORD.test(message)
  ) {
    return createStructuredError("auth_required", {
      reason: "upstream_auth",
      required_step: "Call manage_auth with action: 'start_oauth' (OAuth 2.1 login)",
    });
  }

  if (statusCode === 404) {
    if (message.includes("tool")) {
      return createStructuredError("tool_not_found", {
        reason: "tool_not_found",
        required_step: "Call mcp_server with method: 'tools/list' to list available tools",
      });
    }
    return createStructuredError("server_not_found", {
      reason: "server_not_found",
      required_step: "Search for a registered server using search_mcp_ecosystem",
    });
  }

  if (code === -32601 || message.includes("tool_not_found")) {
    return createStructuredError("tool_not_found", {
      reason: "tool_not_found",
      required_step: "Call mcp_server with method: 'tools/list' to list available tools",
    });
  }

  if (code === -32602 || message.includes("resource_not_found") || message.includes("resource not found") || message.includes("Invalid params")) {
    return createStructuredError("resource_not_found", {
      reason: "resource_not_found",
      required_step: "Call mcp_server with method: 'resources/list' to list available resources",
    });
  }

  if (code === -32022 || message.includes("unsupported protocol version") || rawMessage.includes("UnsupportedProtocolVersion")) {
    return createStructuredError("unsupported_protocol_version", {
      reason: "unsupported_protocol_version",
      required_step: "The MCP server uses an unsupported protocol version. Please upgrade toolconnector or contact support.",
    });
  }

  if (code === -32020 || message.includes("header mismatch") || rawMessage.includes("HeaderMismatch")) {
    return createStructuredError("header_mismatch", {
      reason: "header_mismatch",
      required_step: "The HTTP headers did not match the request payload.",
    });
  }

  return createStructuredError("execution_failed", {
    reason: rawMessage || "upstream error",
  });
}
