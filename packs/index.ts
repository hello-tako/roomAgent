import agencyPack from "./agency/pack.json";
import commercePack from "./commerce/pack.json";
import creatorPack from "./creator/pack.json";
import devPack from "./dev/pack.json";
import educationPack from "./education/pack.json";
import localizationPack from "./localization/pack.json";
import researchPack from "./research/pack.json";
import supportPack from "./support/pack.json";
import {
  createPackRegistry,
  validatePackManifest,
  type IndustryPackManifest,
} from "../packages/schemas/src/index";

const RAW_BUILTIN_PACKS = [
  devPack,
  creatorPack,
  commercePack,
  researchPack,
  supportPack,
  agencyPack,
  educationPack,
  localizationPack,
] as const;

export const BUILTIN_PACKS: readonly IndustryPackManifest[] = createPackRegistry(
  RAW_BUILTIN_PACKS.map((pack) => validatePackManifest(pack)),
).list();
