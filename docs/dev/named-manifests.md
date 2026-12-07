# Named manifests

The APP instance contract accepts a dictionary at the manifest root. Each name maps to a configuration with `settings` and optional `options`. The chosen configuration and runner determine which options are available. An option name declared by both sources makes the pair incompatible. Saved values stay on the APP and are revalidated when the pair changes.

An inline manifest source can include `templates`, a dictionary that associates configuration names with `{runner,template}` for the panel editor. File sources stay external. Choosing a form while following a file starts a new inline manifest from the form's defaults.

## Legacy worker configuration

A package may offer several entries under `run`. Each entry must match the strict schema of an available runner installation to appear in the APP's configuration choices. The controller checks the saved choice against the current source file and runner declaration at launch. Removing the selected variant leaves the APP available for configuration. The caller who selects a pair needs `$.app.runnerConfiguration.set` for that pair. Revoking that permit blocks subsequent launches.

This file manifest provides a one-shot JSON RPC process and a separate command for a byte-stream method. The commands inherit the manifest directory as their working directory. An inline process uses an absolute working directory. An individual command can specify its own `cwd`.

```json
{
  "options": {
    "logLevel": {"type":"enum","values":["info","debug"],"default":"info"},
    "token": {"type":"text","label":"Service token","required":true,"secret":true}
  },
  "run": {
    "worker": {
      "settings": {
        "rpc": {
          "command":"node",
          "args":["service.mjs"],
          "env":{"TOKEN":{"from":"options","select":"/token"}}
        },
        "features": {
          "inspect":{"type":"method","version":"1","description":"Inspect this service."},
          "export":{
            "type":"method","version":"1","description":"Write the selected report.","pipe":true,
            "schema":{"input":{"type":"object","required":["report"],"properties":{"report":{"type":"string"}}}},
            "command":{
              "command":"node","args":["export.mjs",{"from":"parameters","select":"/input/report"}],
              "env":{"REQUESTED_BY":{"from":"parameters","select":"/caller"}}
            }
          }
        }
      },
      "executors":{"mode":"oneShot","poolSize":2}
    }
  }
}
```

A Pattern is a string, a JSON Pointer selection or a replacement. `from` selects `options`, the variant's `settings` as `configuration`, or controller-assigned `parameters` containing `input` and `caller`. A selected string is copied directly. Other JSON values are serialized. A missing optional option produces an empty string. Configuration selections accept `"resolve":true` to evaluate the selected Pattern. Active reference cycles fail. Expansion is bounded to 48 nested evaluations and 1 MiB per result.

```json
{"value":"Requested by {{who}}","replace":{"who":{"from":"parameters","select":"/caller"}}}
```

Replacement runs once. A token introduced by a replacement remains literal. An author can reference a secret in settings sent to a runner, including instructions sent to a model. Treat the package and runner as trusted with those values. Public option reads return the presence and validity of a secret. Launch values are expanded in memory. Removing a package field retains the APP's explicit value until the user unsets it or deletes the APP.

Existing single-run manifest sources retain their original file paths, profile, permissions and installed runner binding. They appear as the `legacy` configuration in the selection API.

[Manage an APP](../manage-app.md) · [Runner registration](runners/registry.md)
