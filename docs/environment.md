# Environment variables

> This page describes pappai v2.

Every node except a lease has environment variables: `env: {inherit, vars}`. A node starts from the computed variables of its parent (`inherit`, default `true`) and applies its own `vars`. The workspace sets `HOME=/workspace`.

```json
{
  "inherit": true,
  "vars": {
    "PATH": [{"$": "env.PATH"}, ":/opt/bots/bin"],
    "HOME": [{"$key": "home"}],
    "TOKEN": null
  }
}
```

A value is a literal string, `null` (the variable is absent, even if the parent sets it) or a list of parts. A part is a literal, `{"$": "env.NAME"}` (the parent's value, also with `inherit: false`) or `{"$key": NAME, "origin"?}` (the root path of a key the node has [open](files.md); `origin` is `"."` by default, `".."` or a node ID). Names use letters, digits and `_`; the prefix `PAPPAI_` is reserved. Secrets do not belong in node variables.

Read and replace with `$.env.get` and `$.env.set({env, baseVersion?})`; `$.env.state` returns the computed values, the parent's values and broken references. A broken reference stops a launch with `reason: "env"`. A process without a requested working directory starts in `$HOME` when it is reachable, otherwise in `/tmp`; a requested one that is not reachable fails the launch ([processes](processes.md)). `discover({home: true})` includes each visible node's computed `HOME`.
