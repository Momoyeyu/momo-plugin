/** Translate the Mod's tool arguments into an existing account-policy change. */
export function prepareSettingsChange(name, args) {
  if (name !== 'mod_settings_qq_group_replies' || Object.keys(args).length !== 1 ||
      typeof args.enabled !== 'boolean') return null;
  return { setting: 'qq.groupProactiveReply', enabled: args.enabled };
}
