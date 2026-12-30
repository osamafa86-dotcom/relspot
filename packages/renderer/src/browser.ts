import { type Browser, chromium } from "playwright";

const ARGS = [
  // Pages load through the resource router only. These close the paths around it:
  // no host name resolves, no proxy is used, and WebRTC cannot open its own sockets.
  "--host-resolver-rules=MAP * ~NOTFOUND",
  "--no-proxy-server",
  "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
  // The same pixels on every machine.
  "--force-color-profile=srgb",
  "--font-render-hinting=none",
  "--hide-scrollbars",
];

/** Starts the headless browser that draws templates. */
export function launchChromium(chromiumPath?: string): Promise<Browser> {
  return chromium.launch({
    args: ARGS,
    ...(chromiumPath ? { executablePath: chromiumPath } : {}),
  });
}
