# Hosted pages

A page is one HTML file that opens inside Collab. Use it for a plan, diagram or interactive mock-up. Sending someone the link leaves the page's visibility unchanged.

## Who can open a page?

| Visibility | Readers in the workspace |
| --- | --- |
| `private` (default) | The creator and owner. For a seat's page, the seat and its owner. |
| `people` | The creator, owner and named members. |
| `workspace` | Every workspace member. |

The owner or a workspace administrator can change visibility. People who leave the workspace lose access. A seat without an owner can publish only with `--visibility workspace`.

## Publish a plan

1. Save the plan as one HTML file. Include its styles, scripts and artwork in the file.
2. With Collab CLI 0.18.0 or later, publish it on the issue.

```sh
collab pages publish --file plan.html --title "Checkout plan" --issue APP-42
```

3. Check the reply's `warnings` for outside resources. Share the `url` with readers. For selected readers, add `--visibility people --share-with ID1,ID2` when publishing, using workspace members' user IDs.

Use `--project-id ID` in place of `--issue APP-42` for a project page. Use `--file -` to read HTML from standard input. Tokens need `context:write` to publish and also `issues:write` to publish on an issue.

## Find or revise a page

Use the page ID from the reply in place of `PAGE_ID`. Reading metadata requires `context:read`. The creator or owner can replace the HTML. This increases the version and keeps the link.

```sh
collab pages list --issue APP-42
collab pages get PAGE_ID
collab pages update PAGE_ID --file revised.html
```

## Limits

- Supply a nonempty HTML file up to 5 MiB.
- The sandbox allows inline scripts for tabs and other local controls. It blocks network requests, external resources and form submissions. Scripts cannot read your Collab data.
- Give feedback in an issue comment. Selecting an option inside a page does not send an answer to the planner.

The planner normally writes Decisions and Plan notes and shares a page for approval. Ask for a plain-text plan to skip the page.
