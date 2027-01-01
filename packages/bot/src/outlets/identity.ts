import type { MediaItem, SizeId, TemplateManifest } from "@relspot/core";
import type { BotConfig } from "../config.ts";
import { misfit } from "../draft.ts";
import { PLATFORMS, type Platform } from "../platforms.ts";
import type { JobRow, OutletRow, Store } from "../store/store.ts";
import { type OutletProfile, plainProfile } from "./profile.ts";
import { type OutletTask, outletInWords } from "./prompts.ts";

/** What a request is made by: the outlet it is for, in the version it has, over the bot's settings. */
export interface Identity {
  /** Undefined for a request that is for none yet, and for one older than the outlets. */
  outlet: OutletRow | undefined;
  /** The outlet's profile, or one that sets nothing. */
  profile: OutletProfile;
  /** The outlet's name where people have to be told it: while there are several. */
  shownName: string | undefined;
  /** There are several outlets: a request can be taken to another. */
  several: boolean;
  sizes: SizeId[];
  networks: Platform[];
  /** The longest a video may be: the shorter of the outlet's limit and the settings'. */
  maxSec: number | undefined;
  /** The outlet's among these templates; all of them when none of its can carry such files. */
  templates(
    all: TemplateManifest[],
    kinds: readonly MediaItem["kind"][],
    subtitled?: boolean,
  ): TemplateManifest[];
  /**
   * What it holds to, as the model is told it for this. Nothing to tell of one that sets nothing.
   * `translated`: the texts are written in the editor's language, and the program sees to its own.
   */
  rules(task: OutletTask, translated?: boolean): { outlet?: string };
}

export function identityOf(
  job: Pick<JobRow, "outletId" | "outletVersion">,
  deps: { store: Store; config: Pick<BotConfig, "defaultSizes" | "platforms" | "montage"> },
): Identity {
  const { store, config } = deps;
  const outlet =
    job.outletId === null ? undefined : store.outlet(job.outletId, job.outletVersion ?? undefined);
  const profile = outlet?.profile ?? plainProfile("-");
  const limits = [profile.maxVideoSec, config.montage.maxSec].filter((sec) => sec != null);
  const several = store.outlets().length > 1;
  return {
    outlet,
    profile,
    shownName: several ? outlet?.profile.name : undefined,
    several,
    sizes: profile.sizes.length > 0 ? profile.sizes : config.defaultSizes,
    networks:
      profile.networks.length > 0 ? profile.networks.flatMap((id) => PLATFORMS[id] ?? []) : config.platforms,
    maxSec: limits.length === 0 ? undefined : Math.min(...limits),
    templates: (all, kinds, subtitled) => {
      const own = all.filter(
        (manifest) =>
          profile.templates.includes(manifest.id) && misfit(manifest, kinds, subtitled) === undefined,
      );
      return own.length > 0 ? own : all;
    },
    rules: (task, translated) => {
      const words = outletInWords(profile, task, translated);
      return words === "" ? {} : { outlet: words };
    },
  };
}
