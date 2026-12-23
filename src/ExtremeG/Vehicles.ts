/**
 * XG2 rider resource names in selectable-bike order. Each index pairs with the corresponding entry
 * in bikes.
 */
export const riders = [
    'Velocity',
    'Roxy',
    'Mooga',
    'Grimace',
    'Billy',
    'Bird1',
    'Iva',
    'Albeano',
    'Phlux',
    'Honda2',
    'Toxic',
    'Tiger',
    'Alien',
];
/** Model resource names for the thirteen selectable XG2 bikes. The tenth slot uses Bike10a. */
export const bikes = riders.map((_, i) => (i === 9 ? 'Bike10a' : `Bike${i + 1}`));
/**
 * Additional XG2 vehicle models displayed in the lineup, including the alternate tenth bike and
 * enemy vehicles.
 */
export const extraBikes = [
    'Bike10',
    'Bike99',
    'Enemy',
    'Enemy1',
    'Enemy2',
    'Enemy3',
    'Enemy4',
    'Enemy5',
    'Enemy6',
    'Enemy7',
];
