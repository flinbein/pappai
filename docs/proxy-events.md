# Proxy events

On an APP, open the manifest template menu and choose **Proxy events · process**. Add a rule, give it a name, and enter a jq condition, target node ID, method name and jq payload. **Browse** lists visible nodes or the target’s JSON methods. You can also type a known ID or method name.

For example, to forward an incoming mail event to the `tasks.create` method on `TASKS`, use these fields.

| Field | Value |
| --- | --- |
| Name | Create task from mail |
| When · jq | `.from == "MAILBOX" and .event == "mail.received"` |
| Target node | `TASKS` |
| Method | `tasks.create` |
| Payload · jq | `{title: .data.subject}` |

**Preview routing** runs the rules on the sample event shown in the editor. For `{"from":"MAILBOX","event":"mail.received","data":{"subject":"Invoice"}}`, the preview shows the selected rule, `TASKS`, `tasks.create` and `{"title":"Invoice"}`. Preview never calls the target.

The first matching rule wins. Each condition must emit one boolean and a matching rule’s payload must emit one JSON value. A condition such as `.data.items[]` can emit multiple values. Use an expression such as `any(.data.items[]; .urgent)` to produce one boolean. When no rule matches, the process exits without sending a request. jq and destination method errors appear in executor stderr.

Use the row arrows, drag a grip, or press Ctrl+Shift+Up/Down to change rule priority. Tab moves between actions, Enter activates one, and Ctrl+S finishes editing a field. The narrow layout opens each rule on its own screen.

Configure the APP’s [personal subscriptions](app-exchange.md#personal-subscriptions) separately. Enabled allowing subscriptions supply optional condition suggestions. The editor labels selectors and name patterns so you can write the jq comparison you need. Manifest subscriptions can also deliver events. The running APP needs event permissions and permission to call each destination.

**Review and apply** shows the generated manifest and checks the APP’s current status. **Apply manifest** saves it with your effective permissions. When reopening a saved proxy variant, the editor restores the ordered rules from its template metadata. Applying to a file source saves inline JSON and ends file tracking. The confirmation lists the settings retained by the replacement.
