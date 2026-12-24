import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerSettings } from "./src/settings-ui.ts";
import { registerZg } from "./src/tool.ts";

export default function piZvecGrepExtension(pi: ExtensionAPI): void {
  registerZg(pi);
  registerSettings(pi);
}
