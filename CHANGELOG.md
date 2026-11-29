# Changelog

## 0.1.1

- Folder settings with `${HOME}`, `${DESKTOP}`, `${DOCUMENTS}`, `${DOWNLOADS}`, `$HOME` or `%USERPROFILE%` now point to the right folder. Claude Desktop passed the default images folder of the extension as `${HOME}/Downloads/ClipCloud` without replacing `${HOME}`, so images were saved to a folder named `${HOME}` inside the home folder.
- A folder with an unknown `${...}` variable is never created; the assistant gets the links and a note instead.

## 0.1.0

First release.

- Tools: `generate_image`, `get_image`, `list_styles`, `estimate_cost`, `get_balance`, `get_integration_guide`.
- Server instructions for AI assistants: style choice, prompts, waiting for slow images without starting a second paid generation, cost.
- Saving images to a folder, with an optional default folder (`CLIPCLOUD_SAVE_DIR`). Existing files are never replaced.
- Progress notifications while waiting.
- Structured results (`structuredContent` with an output schema) for every tool except the guide.
- Prompts `image`, `cover` and `integrate`, shown as commands in apps that support them.
- Server icon and website link for apps and the MCP Registry.
- `get_integration_guide` and the `integration` folder: the ClipCloud API guide and tested clients for JavaScript, Python, PHP and curl, so assistants can add image generation to the user's own app.
- Remote server at `https://clipcloud.cliplabs.top/mcp` (Streamable HTTP) for apps that connect by address; the key goes in the `Authorization` header or `?apikey=`.
- Claude Desktop extension (`clipcloud.mcpb`) with the key and the images folder set at install.
