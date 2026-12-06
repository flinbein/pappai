# Web terminal

Sign in and open **Terminals** in the sidebar. Select **+** to open the launch form. Press Enter or select **Run** to start a sandboxed terminal. The default command is the executable named by `SHELL` in the USER's saved environment, with `/bin/sh` as the fallback. The **cwd** section defaults to the saved `HOME` or `/workspace`. To start a different installed program, enter its name and arguments, for example `node` or `node "/workspace/my script.js"`. For a shell pipeline, explicitly invoke a shell, for example `/bin/sh -c 'ls /tmp | sort'`.

Use **+** again to open another terminal. Each terminal has its own process, input and scrollback. Switching tabs or visiting another workspace pane keeps the terminals running. Reloading restores the selected tab, including its group. A removed tab or a new shared session opens **+**. The tab displays the program name or its current title. The status icon pulses when the process changes state. Hover over it to see the state or exit code. The icon remains still when reduced motion is enabled.

Quote arguments containing spaces, use `''` for an empty argument and escape literal quotes or backslashes. To set a variable for one command, use `env MODE=test node /workspace/script.js`. Open **Theme** to preview a palette in the launch form. The selected palette also applies to the new terminal.

Open **stdio** to choose an input and output for a command or a method that supports pipes. For `stdin`, choose **Keyboard**, **Local file**, or **Server file**. For `stdout`, choose **Screen**, **Download**, or **Server file**. Enter an absolute path for a server file. A file input consumes the file through EOF. Redirected commands use pipes, while an ordinary command with **Keyboard** and **Screen** uses a PTY. The tab shows `stderr` and the exit code. Use **Stop** to interrupt a redirected process.

The signed-in USER needs read access to the server input and write access to the server output, including when starting an administrator command or an APP method. The paths must refer to ordinary files and use directories without symlinks. When the output already exists, choose **Replace**, **Append**, or **Cancel** in the new tab before the process starts. Input and output must identify different files. Server output is written directly, so bytes already written remain on failure or cancellation.

In **Files**, **Open shell here** starts a sandboxed shell in the selected directory. **Run** on an executable file opens a launch form with the command and working directory filled in. Drop a single file onto the executable to fill in `stdin` as well. **Edit** opens the selected file in a sandboxed terminal using the saved `EDITOR` setting and defaults to `nano`. To insert a file path or a workspace node ID into a terminal, drag its tree row onto the terminal screen.

A node can advertise an interactive action in its help with `type:"method"` and `terminal:true` or `pipe:true`. Open that action to see its terminals and fill in the input, then choose **Run**. The method takes JSON input. Pipe mode supports separate standard input, output and error channels. The sidebar groups these sessions by node and method. The **Terminals** root counts every session. Use a group’s context menu to close all sessions or only those with no running process. **New command** opens the method’s form. Close a starting or running terminal with **×** and confirm, or use **Shift+click** to close it immediately. [Try interactive Codex login](codex.md)

Press **Escape** while a finished terminal has focus to close it. In copy mode, **Escape** closes the copy controls first.

Use **Run again** beside **×** or in a finished session’s context menu to repeat its original command or method in the same tab. The previous output and a separator remain in scrollback. Press **Ctrl+Enter**, or **⌘+Enter** on macOS, while the finished terminal has focus. Repeat runs use the original arguments, working directory, and stdio routing. The launch settings are kept in browser memory for the session, and existing server output files still require confirmation.

Run `pappai me` to see the calling node's ID, parent ID, type and name. A sandboxed shell acts as the signed-in USER. An unrestricted root shell acts as the workspace (`~`), including when opened from the web. In that shell, `pappai -u NODE_ID me` selects a working USER, APP or TEAM for one command. Use `pappai -r NODE_ID discover` to narrow visibility while keeping the caller identity. A sandbox cannot select another identity.

`pappai discover` lists visible nodes and `pappai help --doc NODE_ID` displays their help. Use `pappai call NODE_ID METHOD '{}'` to call a method and `pappai cli NODE_ID FEATURE` for an interactive action. An action can have narrower RPC access than its caller. [Command reference](dev/terminal-cli.md)

Choose a theme on **+**, or use **🎨** in the tools row to change the active terminal. The theme colors its ANSI output, tab and toolbar. The browser remembers the last choice for new terminals. Each open tab keeps its own theme.

HTTP and HTTPS URLs in terminal output are clickable. The web terminal displays inline images sent as SIXEL or iTerm2 graphics. The container includes `viu`. Run `TERM_PROGRAM=iTerm.app viu /workspace/image.png` to select iTerm2 graphics for that command, or run `viu /workspace/image.png` for colored blocks. Inline images are visible in windows receiving the live output. Opening or reloading a window restores text history from the shared session without its images.

| Icon | Meaning |
| --- | --- |
| Yellow ring | The terminal is connecting or starting its program. |
| Green circle | The program started. |
| Gray square | The program exited with code 0 or the connection ended without a reported exit code. |
| Red square | The program exited with a nonzero code. Hover over the square for the code. |
| Red cross | Startup failed. The tab displays the startup error in place of the terminal. |

When a program exits, its tab keeps the output for reading and copying. The **×** on a tab removes it and ends its connection. Other terminal tabs stay open. In browsers with SharedWorker support, windows signed in with the same session share the terminal list and its live output. Only one window controls each terminal. Other windows show a scaled view with diagonal shading. Selecting a terminal by tab, horizontal scroll or two-finger swipe takes control of that terminal. Returning to a window takes control of its displayed terminal after a short pause. Clicking another tab or **+** as you return leaves the previous terminal with its current owner. If the diagonally shaded preview is still visible, the first key or click activates it and is consumed. The next input reaches the program. Horizontal scrolling and two-finger swipes switch terminal tabs in either mode. Closing a browser window keeps its terminals available in other open windows. After the last window closes, the browser may briefly retain them for a reload. Signing out closes the terminals for that web session.

The toolbar starts hidden. With the terminal focused, tap and release Shift twice to open the clipboard, font and fullscreen controls. Tap the screen with two fingers to open the input keys. Repeat the same gesture on its open row to hide it. Tap the screen to open the keyboard. In a terminal program that enables mouse input, a short tap also sends a left click at the touched cell. Swipe to scroll, pinch to resize the text, or hold a word to select it and drag the handles to adjust the selection.

The input row has Esc, Tab, arrows, Ctrl, Alt and Shift. A selected modifier stays active across toolbar presses. Tap it again to release it, or type on your keyboard to use it once and release it. For example, select Alt and swipe left twice for two Alt+Left presses. Select Shift to send Shift+arrow or reverse Tab. Tap or hold the arrow pad for instructions. Drag in the desired direction to send an arrow and keep holding after the drag to repeat.

After Shift, the input row has **Nav**, **Fn**, **Ins** and **Del**. On Nav, swipe up for Page Up, down for Page Down, left for Home or right for End. Hold after a vertical swipe to repeat. Ins sends Insert and Del deletes forward in programs that support it. These keys honor the selected modifiers.

Tap **Fn** to show F1–F12. Swipe horizontally to reach the later keys on a narrow screen. Tap a function key to send it with the selected modifiers and return to the input row. Tap **↩** on the right to return without sending a key.

A visible, connected terminal requests a screen wake lock in both ordinary and fullscreen views. The request is released when you hide or close the terminal and renewed when you return to a connected terminal. This requires a secure context and a browser that supports screen wake locks. Device power-saving settings can override the request.

Tap ☰ to switch to Copy, Paste, A+, A−, theme and fullscreen. Tap ⌨ to return to the input keys. Both switches stay at the right edge while you scroll the other buttons. Hold a button to read its hint. Releasing after a hold performs no button action. Copy and Paste also support the desktop shortcuts Ctrl+Shift+C and Ctrl+Shift+V.

Copying with no selection opens a read-only snapshot at the current scroll position. Use the system selection handles, **Copy selected** or **Copy all**. Escape, **×**, a two-finger tap or double Shift returns to the terminal. If the browser denies clipboard access, the paste action opens a text field for the system paste menu. Pasted line breaks are sent to the terminal.

Swipe horizontally with two fingers on the terminal or a trackpad to move between tabs and the launch form. On a tab with a startup error, the gesture works across the entire pane, including the empty area below the message. The carousel stops at each end. Pinching on a trackpad or touchscreen adjusts the terminal font.

Use **Ctrl+Shift+Enter**, a three-finger tap or the fullscreen button to toggle fullscreen. Fullscreen shows only the terminal and its optional toolbar. A sandboxed terminal uses the USER's effective file and network permissions. Its default working directory and `HOME` are the user's private `/tmp`, shared between that user's sandboxes. For a USER with full permits, **Run** uses the same file and network limits as an APP with full permits. It has writable `/workspace` and private `/tmp`, read-only base system directories and external network access. The controller's private runtime stays outside the sandbox. **Run as administrator** is available with a fully trusted chain of `permissions: null`. It uses the selected working directory and runs with the rights of the pappai process inside the container.

The program runs with the USER's effective permissions. A private executable or PROFILE login used by an APP runner remains subject to those permissions. In a sandbox, ending the session also terminates background processes. In an administrator's regular terminal, a detached job with redirected streams, such as `nohup command </dev/null >job.log 2>&1 &`, may continue running.

Keep files that must survive container replacement on a mounted persistent volume such as `/workspace`. Grant the USER access to the relevant directory. [Workspace permissions](workspace.md) · [Terminal internals](dev/web-terminal.md)

## USER environment

Call `$.user.env.list({})` on the USER to read terminal defaults. Call `$.user.env.set({"key":"HOME","value":"/workspace/ivan"})` to set a variable. Set its value to null to remove it. The ordinary method permission controls delegation. Granting write access lets the caller influence future programs run with the target USER's permissions.

New ordinary terminals inherit these values. Explicit launch values take precedence. An accessible absolute HOME is used as the initial directory. APP executors and method terminals have their own environments. Names starting with `PAPPAI_` are reserved.

User environment defaults apply only to sandboxed terminals. **Run as administrator** uses the command selected in Files or entered in the form. It starts in the chosen working directory, with `/root` as the administrator default when the working directory is cleared.
