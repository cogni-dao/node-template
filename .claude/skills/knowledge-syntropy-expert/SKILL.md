---
name: knowledge-syntropy-expert
description: Plan, curate, refine, or debug a Cogni knowledge hub. Use when deciding what deserves an atom, which domain owns it, whether to refine or extend, or how hub knowledge should compound without documentation sprawl.
---

# knowledge-syntropy-expert

This file is only the trigger. The knowledge hub is the authoritative, refinable contract.

Read these node-owned entries via MCP first (`knowledge_read(id)` with `COGNI_NODE_API_KEY`), falling back to HTTP if MCP is unavailable:
- `knowledge-syntropy-expert` (`GET https://node-template.cognidao.org/api/v1/knowledge/knowledge-syntropy-expert`)
- `knowledge-syntropy-protocol` (`GET https://node-template.cognidao.org/api/v1/knowledge/knowledge-syntropy-protocol`)
- `cogni-domain-taxonomy` (`GET https://node-template.cognidao.org/api/v1/knowledge/cogni-domain-taxonomy`)

Do not reconstruct or preserve a fallback copy in this repository.
