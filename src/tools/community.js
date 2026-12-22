import { loadGroup } from "../groups.js";
import { searchCommunityPrs } from "../lib/community.js";

const OPTIONAL_GROUP_MISSING_CODES = new Set(["missing_data_root", "missing_group", "missing_manifest"]);

async function loadOptionalGroup(explicitGroupName) {
  if (explicitGroupName) return loadGroup(explicitGroupName);
  try {
    return await loadGroup();
  } catch (error) {
    if (error && OPTIONAL_GROUP_MISSING_CODES.has(error.code)) return null;
    throw error;
  }
}

export async function handleSearchCommunityPrs(args) {
  const loaded = await loadOptionalGroup(args.group);
  return searchCommunityPrs(loaded, {
    model: args.model,
    feature: args.feature,
    category: args.category,
    days: args.days,
    limit: args.limit,
  });
}
