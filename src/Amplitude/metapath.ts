/** The front-end screens of the solo path, in order. */
export const metaScreenPath = [
    'start',
    'main',
    'f_confirm',
    's_mode',
    's_g_sel_skill',
    's_g_sel_arena',
    's_g_sel_song',
];

/**
 * The transition screen flown through on going forwards from each screen of `metaScreenPath`, or
 * null to change directly.
 */
export const metaForwardTransitions: (string | null)[] = [
    'start2main',
    'main2solofreq',
    'solofreq2soloskill',
    null,
    'soloskill2soloarena',
    'soloarena2solosong',
];

/**
 * The transition screen flown through on going back from each screen after the first of
 * `metaScreenPath`, or null to change directly.
 */
export const metaBackTransitions: (string | null)[] = [
    'main2start',
    'solofreq2main',
    'soloskill2solofreq',
    null,
    'soloarena2soloskill',
    'solosong2soloarena',
];

/** The screen the front end shows before the title. */
export const metaFirstScreen = 'pre_logo';

/** Every screen the solo path shows, transitions included. */
export const metaPathScreens: string[] = [
    metaFirstScreen,
    ...metaScreenPath,
    ...[...metaForwardTransitions, ...metaBackTransitions].filter((s): s is string => s !== null),
];
