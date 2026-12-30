// What the failure categories mean and which service to name: the router and the
// root-cause agent share these definitions, and the eval labels follow them.
export const CATEGORY_GUIDE = [
  'Categories. Choose by what failed, not by what triggered it:',
  '- config: a setting is wrong in itself (address, name, key, flag), so things fail even at normal load.',
  '- resource-exhaustion: a limited pool or quota of the system itself is used up (connections, threads, handles, slots),',
  '  also when a config change, a deploy or a slow query caused the extra use.',
  '- memory: a process runs out of memory. disk: a volume is full or failing. certificate: a certificate is expired or invalid.',
  '- dependency: something a service calls (another service, a cache, an external API) is down, too slow or refuses it,',
  '  including when that service calls it too often.',
  "- code: a bug in the service's own code: an exception or wrong result that comes from its own source lines, such as a missing",
  '  value, a division by zero or a wrong type, and that none of the categories above explains.',
  '- other: none of these.',
  'When a changed or wrong setting is the reason a dependency cannot be reached or used, the category is config.',
].join('\n');

export const SERVICE_GUIDE = [
  'Which service to name: the one whose code, settings or resources must change to end the incident.',
  '- When a service uses up a shared resource, name the service that uses it up, not the one that owns the resource.',
  '- For dependency, name the service that calls the dependency and fails, and name the dependency in the summary.',
  'Use a service name from the services list.',
].join('\n');
