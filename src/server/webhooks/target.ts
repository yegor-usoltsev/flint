import { lookup } from "node:dns/promises";
import { BlockList, isIPv4 } from "node:net";

import { Data, Effect } from "effect";

import { Config } from "~/server/config";

export class Undeliverable extends Data.TaggedError("Undeliverable")<{
  readonly message: string;
}> {}

const blockList = (family: "ipv4" | "ipv6", blocks: string) => {
  const list = new BlockList();

  for (const block of blocks.split(" ")) {
    const [network = "", prefix] = block.split("/");

    list.addSubnet(network, Number(prefix), family);
  }

  return list;
};

const reservedIpv4 = blockList(
  "ipv4",
  "0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.0.0.0/24 192.0.2.0/24 192.88.99.0/24 192.168.0.0/16 198.18.0.0/15 198.51.100.0/24 203.0.113.0/24 224.0.0.0/3"
);

// oxlint-disable-next-line sonarjs/no-hardcoded-ip -- The IPv6 block that the internet routes.
const globalIpv6 = blockList("ipv6", "2000::/3");

const reservedIpv6 = blockList(
  "ipv6",
  "2001::/23 2001:db8::/32 2002::/16 3fff::/20"
);

export const isPublicAddress = (address: string) =>
  isIPv4(address)
    ? !reservedIpv4.check(address)
    : globalIpv6.check(address, "ipv6") && !reservedIpv6.check(address, "ipv6");

const resolve = (hostname: string) =>
  Effect.tryPromise(
    async () => await lookup(hostname.replaceAll(/[[\]]/gu, ""), { all: true })
  ).pipe(Effect.orElseSucceed(() => []));

export const resolveTarget = Effect.fnUntraced(function* (target: string) {
  const { webhookPrivateOrigins } = yield* Config;
  const url = new URL(target);
  const isPrivateAllowed = webhookPrivateOrigins.includes(url.origin);

  if (!isPrivateAllowed && url.protocol !== "https:") {
    return yield* new Undeliverable({ message: "The URL must use https" });
  }

  const addresses = yield* resolve(url.hostname);

  if (
    addresses.length === 0 ||
    (!isPrivateAllowed &&
      !addresses.every(({ address }) => isPublicAddress(address)))
  ) {
    return yield* new Undeliverable({
      message: "The host does not resolve to a public address",
    });
  }

  return { addresses, url };
});
