---
version: "0.1.2"
level: auto
processes:
  design: copilot
  implementation: auto
  testing: auto
  documentation: auto
---

This format is based on [AI-DECLARATION.md](https://ai-declaration.md/en/0.1.2).

## Notes

- Written by Claude (Sonnet 5.5), an AI coding agent, in one unattended session from a brief. The design follows the solution plan's component and requirement statements and the sibling rest-surface; the code, tests and documentation are Claude's. Nobody has reviewed the code.
- What checks exist: protocol tests over HTTP with a stand-in runner (parse error, invalid request, unknown method, invalid params, notifications, batch order, one-at-a-time execution, the cap, 204 for no reply, token check first, 405/406/415/404). Tests over HTTP and raw sockets against the real `graphql-command-runner` on an embedded PostgreSQL 18 cover results with links as bare IDs, wire forms, each outcome's code, tenant isolation, idempotency keys, a mixed batch whose failures leave the other calls' effects, the token check before any body arrives (no `100 Continue`, connection closed), and 413 by stated length and while streaming. One file uses jwt-tenant-auth's real token check against its local issuer.
- What doesn't: no human code review, no security audit, no fuzzing, no load or flood test, no HTTP/2 or TLS, no third-party JSON-RPC client run against it, and no test through service-surfaces-host.
