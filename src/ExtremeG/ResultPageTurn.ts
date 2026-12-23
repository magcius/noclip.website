/** Pages available on the XG2 post-race results panel. */
export const enum ResultPage {
    /** Race finish order and finishing times. */
    Finish,
    /** Lap-by-lap times for the selected racer. */
    Laps,
    /** Championship standings and points awarded. */
    Points,
}

function wrap(value: number): number {
    const positive = value < 0 ? Math.fround(value + 360) : value;
    const whole = Math.trunc(positive);
    return Math.fround(Math.fround((whole % 360) + positive) - whole);
}

/** Simulates the rotating results panel and times the text and points reveals. */
export class ResultPageTurn {
    /** Page requested by the most recent selection. */
    public target = ResultPage.Finish;
    /** Page currently facing the viewer during the turn. */
    public page = ResultPage.Finish;
    private rotation = 0;
    /**
     * Reads the signed rotation of the panel.
     * @returns Panel rotation in degrees, wrapped into the interval above −180 and up to 180.
     */
    public get angle(): number {
        return this.rotation > 180 ? this.rotation - 360 : this.rotation;
    }
    /** Current text brightness multiplier during the selection transition. */
    public textFade = 1;
    /** Whether text is currently fading toward the dim state. */
    public dimming = false;
    /** Tick at which the lap reveal began, or infinity while it is pending. */
    public lapStart = Infinity;
    private pointsStart = Infinity;
    /** Tick scheduled for the points award, or infinity while it is pending. */
    public pointsAward = Infinity;
    private velocity = 0;
    private direction = 1;
    private tick = 0;

    /**
     * Selects a results page, optionally animating the transition from the current page.
     * @param page Destination page.
     * @param tick Game tick of the selection. Omit to set the page immediately.
     * @param animate Enables rotation and dimming when a tick is supplied.
     */
    public select(page: ResultPage, tick?: number, animate = true): void {
        if (tick === undefined || !animate) {
            this.target = this.page = page;
            this.rotation = this.velocity = 0;
            this.textFade = 1;
            this.dimming = false;
            this.tick = tick ?? 0;
            if (tick === undefined || this.lapStart > tick) {
                this.lapStart = Infinity;
            }
            if (tick === undefined || this.pointsStart > tick) {
                this.pointsStart = Infinity;
            }
            if (tick === undefined || this.pointsAward > tick) {
                this.pointsAward = Infinity;
            }
            this.enter(this.tick);
        } else if (page !== this.target) {
            this.update(tick);
            this.direction = (page - this.target + 3) % 3 === 1 ? 1 : -1;
            this.target = page;
            this.dimming = true;
        }
    }

    private enter(tick: number, through = tick): void {
        if (this.page === ResultPage.Laps) {
            this.lapStart = Math.min(this.lapStart, tick);
        }
        if (this.page === ResultPage.Points) {
            this.pointsStart = Math.min(this.pointsStart, tick);
            const due = Math.max(tick, this.pointsStart + 40);
            if (due <= through) {
                this.pointsAward = Math.min(this.pointsAward, due);
            }
        }
    }

    /**
     * Advances panel rotation and reveal timers to the supplied game tick.
     * @param tick Absolute results-screen tick.
     */
    public update(tick: number): void {
        if (tick < this.tick) {
            this.select(this.target, tick, false);
        }
        const f = Math.fround;
        while (
            this.tick < tick &&
            (this.page !== this.target ||
                this.rotation ||
                this.velocity ||
                this.textFade !== 1 ||
                this.dimming)
        ) {
            this.tick++;
            if (this.page !== this.target) {
                this.velocity = f(this.velocity - 1.5 * this.direction);
                this.rotation = wrap(f(this.rotation + this.velocity));
                if (
                    Math.abs(this.rotation - (this.direction > 0 ? 270 : 90)) <=
                    f(Math.abs(this.velocity) * f(1.1))
                ) {
                    this.rotation = f(this.rotation + (this.rotation < 180 ? 180 : -180));
                    this.page = this.target;
                }
            } else {
                this.velocity = f(this.velocity * f(0.87));
                if (Math.abs(this.velocity) < 0.0001) {
                    this.velocity = 0;
                }
                const wrapped = wrap(f(this.rotation + this.velocity));
                const delta = wrapped > 180 ? wrapped - 360 : wrapped;
                const pull = f(delta / 256);
                this.velocity = f(this.velocity - pull);
                this.rotation = f(wrapped - pull);
                if (this.rotation >= 360) {
                    this.rotation -= 360;
                }
                if (this.rotation < 0) {
                    this.rotation = f(this.rotation + 360);
                }
                if (Math.abs(delta) < 0.1 && Math.abs(this.velocity) < 0.01) {
                    this.velocity = this.rotation = 0;
                }
            }
            const to = this.dimming ? 0.25 : 1;
            this.textFade = f(
                this.textFade +
                    Math.sign(to - this.textFade) * Math.min(f(0.05), Math.abs(to - this.textFade)),
            );
            if (Math.abs(to - this.textFade) < 0.001) {
                this.dimming = false;
            }
            if (this.tick % 2 && Math.abs(this.angle) < 90) {
                this.enter(this.tick);
            }
        }
        if (this.tick < tick) {
            this.enter(this.tick, tick);
        }
        this.tick = tick;
    }
}
