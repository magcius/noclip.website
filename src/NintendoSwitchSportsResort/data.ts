export type Params = Record<string, any>;
export type Placement = [
    position: number[],
    rotation: number[],
    scale: number[],
    hash: string | null,
    clip: string | number | null,
    hideStrongWind: boolean,
    actor?: string,
    modelColor?: number,
];
export type Objects = Record<string, Placement[]>;

export interface Course extends Params {
    id: string;
    lighting: Params;
    objects: Objects;
    spectators: Params[];
}
