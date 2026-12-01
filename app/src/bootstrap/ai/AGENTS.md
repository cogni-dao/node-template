# bootstrap/ai · AGENTS.md

> Scope: this directory only. Keep ≤150 lines. Do not restate root policies.

## Metadata

- **Owners:** @Cogni-DAO
- **Status:** stable

## Purpose

AI tool bindings and tool source factory. Wires tool implementations with injected capabilities at bootstrap time.

## Pointers

- [Tool Use Spec](https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/spec/tool-use.md)
- [Tools Authoring](https://github.com/cogni-dao/cogni/blob/2321821e61dd12aa0cf75d235bd668ff65739109/docs/guides/tools-authoring.md)

## Boundaries

```json
{
  "layer": "bootstrap",
  "may_import": ["bootstrap"],
  "must_not_import": ["app", "features", "core", "adapters"]
}
```

## Public Surface

- **Exports:** `createToolBindings()`, `createBoundToolSource()`, `ToolBindings`, `ToolBindingDeps`, `NODE_LOCAL_TOOL_BUNDLE`, `NODE_LOCAL_TOOL_BINDINGS`, `NODE_LOCAL_CATALOG`, `secretProbeBoundTool`
- **Files considered API:** `tool-bindings.ts`, `tool-source.factory.ts`, `secret-probe.ts`, `tool-availability.ts` (`createNodeToolAvailability`: the provider's `toolAvailability` answer; `core__web_search` is withheld with reason `no_key` unless `NODE_TAVILY_API_KEY` is set, story.0095), `tool-bundle.ts` (`composeToolBundle`: core + node-local + the `@/node-extensions` tool factory's tools; the container builds it once as `container.toolBundle`, which the tool source, the graph executor and the permission catalog read), `node-extensions-host.ts` (`defineNodeExtensions`, `NodeExtensions`, `ToolHost`)

## Responsibilities

- This directory **does**: Wire tool implementations with capabilities, create ToolSourcePort
- This directory **does not**: Execute tools, contain business logic

## Usage

```bash
# Consumed by container.ts automatically
```

## Standards

- Per CAPABILITY_INJECTION: implementations receive capabilities at construction

## Dependencies

- **Internal:** bootstrap
- **External:** `@cogni/ai-core`, `@cogni/ai-tools`

## Change Protocol

- Add new tools to `tool-bindings.ts` when adding to TOOL_CATALOG

## Notes

- Per TOOL_BINDING_REQUIRED: createBoundToolSource throws if any catalog tool lacks binding
- `secret-probe.ts` is the node-local probe (task.0093): a `read_only` tool that declares `secretArgs: ["secret"]` (output `{ok, length}`) and the `secret-probe` graph that offers only it. It is composed into the tool source (`container.ts`) and the in-proc provider's node catalog (`graph-executor.factory.ts`), is executable by graph id `langgraph:secret-probe`, and is not advertised by agent discovery.
