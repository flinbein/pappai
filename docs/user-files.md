# Browse files as a USER

The **Files** tree initially shows `/tmp` and `/workspace` at its root. Entries starting with a dot are hidden inside folders. Select **Show hidden files** beside the root to reveal the other accessible entries.

After signing in, choose **Files** in the sidebar or open `/files/` on the panel host. The controller serves each directory as a page of links. Regular files, including HTML files, are available for download. A panel script can use `fetch` with the same session.

```js
const response = await fetch('/files/workspace/reports/today.txt');
if (response.ok) {
  const path = decodeURIComponent(response.headers.get('X-Pappai-File-Path'));
  console.log(path, await response.text());
}
```

The browser shows branches accessible through the USER's own permissions, ancestors or TEAM memberships. When only one file is allowed, its path is visible from the root. Intermediate pages list only names leading to existing authorized objects. Accessible physical directories also list symbolic links. When following one, the server checks access to both the requested name and the target.

For a sandboxed USER, `/tmp` maps to their private directory. An unrestricted USER who opens the server-side view directly sees the container's temporary directory. The Files sidebar uses the sandbox view, where `/tmp` is private to the USER. Add `?sandbox=1` to a direct download or directory URL to request that view. The trees `/proc`, `/dev`, `/sys` and `/run` are closed. A denied path returns `403`. An allowed but missing object returns `404`. An invalid path returns `400`. Environment preparation or read failures can return a server error.

The server checks permissions for each request. A download already in progress can finish after a permission change or session termination. See [delegated file access](delegated-files.md) for passing files between APPs.

## Directory listing RPC

Call `files.list` on the authenticated web WebSocket or through HTTP JSON-RPC. Send an absolute path in the USER namespace. The result includes the normalized directory path and entries sorted by name with directories first.

```json
{"jsonrpc":"2.0","id":1,"method":"files.list","params":{"path":"/workspace/reports"}}
```

```json
{"jsonrpc":"2.0","id":1,"result":{"path":"/workspace/reports","entries":[{"name":"archive","type":"directory"},{"name":"today.json","type":"file"}]}}
```

The listing omits inaccessible targets and broken links. Clients can navigate by joining the returned path and entry name. Add `"sandbox": true` to list the same paths available to sandboxed file operations and terminal launches. File pickers can filter this result for a particular task. Each file operation independently checks access.

An ordinary file may include `"executable": true` when the USER's sandbox can access the listed inode for execution. The panel uses that indication for the **Run** action. The terminal checks the current file and permissions when the user confirms the launch.

## File operations

Open the context menu of a file or directory for its actions. Ctrl-click a file name to download without changing the selection. Select siblings with Shift-click or the selection checkboxes, then open a directory's context menu to copy or move the selection there. Drop local files on a directory to upload them.

Long operations report progress and pause on name conflicts. **Skip** keeps the existing entry, **Replace** overwrites a file, and **Keep both** picks a free name. **Merge** combines directories and resolves any conflicts within them. **Cancel** stops remaining work. Changes already made stay in place.

### Browser API

- `files.start` takes an `operation` and returns its state and `id`. Use `directory` and `name` for `mkdir`, one source in `paths` and a `name` for `rename`, and `paths` for `delete`. For `copy` and `move`, send `paths` and the target `directory`.
- For `upload`, send `directory` and `uploads`, an ordered array of entries with a `name` and byte `size`. Send each raw body to `PUT /api/file-operations/<id>/uploads/<index>` in order, starting at index zero. The server stages the bodies before applying the batch. The total upload size limit is 1 GiB.
- Poll `files.status` with `id` to read `state`, `completed`, `skipped`, `total` and any `conflict` or `error`. Use `files.resolve` with `id`, a `choice` from the conflict and optional `applyToRemaining`. Use `files.cancel` with `id` to stop the operation.

The browser session that starts an operation owns it. Changes run in the USER's sandbox with current permissions. Operations support ordinary files, directories and symbolic links. Copying a symbolic link preserves the link itself. Mutation paths require ordinary parent directories, so operations do not follow links in those directories. Directory operations can keep partial results when an item fails or the user cancels.
