# Changelog

## Unreleased

### Breaking changes

- MCP requests without a valid authenticated session now return `NOT_AUTHENTICATED` instead of `SESSION_INVALID` when authentication is required. Clients that branch on the old code should update their error handling.
