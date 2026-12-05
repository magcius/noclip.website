export function mountKartMode(parent: HTMLElement): void {
    const launch = document.createElement('button');
    launch.type = 'button';
    launch.textContent = 'Kart mode';
    launch.setAttribute('aria-label', 'Open kart racing prototype');
    Object.assign(launch.style, {
        position: 'fixed',
        zIndex: '10000',
        right: '16px',
        top: '16px',
        padding: '10px 14px',
        border: '1px solid rgba(255,255,255,.35)',
        borderRadius: '6px',
        background: '#20242b',
        color: '#fff',
        font: '600 14px sans-serif',
        cursor: 'pointer',
    });
    parent.appendChild(launch);

    const overlay = document.createElement('div');
    Object.assign(overlay.style, {
        display: 'none',
        position: 'fixed',
        inset: '0',
        zIndex: '10001',
        background: '#101820',
        color: '#fff',
        font: '14px sans-serif',
    });

    const canvas = document.createElement('canvas');
    canvas.setAttribute('aria-label', 'Top-down kart racing prototype. Use arrow keys or WASD to drive.');
    Object.assign(canvas.style, { display: 'block', width: '100%', height: '100%', touchAction: 'none' });
    const close = document.createElement('button');
    close.type = 'button';
    close.textContent = 'Exit kart mode (Esc)';
    Object.assign(close.style, {
        position: 'absolute',
        top: '16px',
        right: '16px',
        zIndex: '1',
        padding: '10px 14px',
        border: '1px solid rgba(255,255,255,.35)',
        borderRadius: '6px',
        background: '#20242b',
        color: '#fff',
        font: '600 14px sans-serif',
        cursor: 'pointer',
    });
    const help = document.createElement('div');
    help.textContent = 'WASD / arrows: drive · Space: brake · Esc: exit';
    Object.assign(help.style, {
        position: 'absolute',
        left: '16px',
        top: '16px',
        zIndex: '1',
        padding: '10px 14px',
        borderRadius: '6px',
        background: 'rgba(0,0,0,.55)',
        lineHeight: '1.5',
    });
    overlay.append(canvas, close, help);
    parent.appendChild(overlay);

    const ctx = canvas.getContext('2d');
    if (!ctx) {
        launch.disabled = true;
        launch.textContent = 'Kart mode unavailable';
        return;
    }

    const keys = new Set<string>();
    const state = { x: 0, y: -260, heading: 0, speed: 0, distance: 0 };
    const fixedStep = 1 / 60;
    const roadRadiusX = 470;
    const roadRadiusY = 300;
    let frame = 0;
    let accumulator = 0;
    let lastTime = 0;
    let running = false;
    let animation = 0;

    const resize = (): void => {
        const ratio = Math.min(window.devicePixelRatio || 1, 2);
        canvas.width = Math.max(1, Math.floor(window.innerWidth * ratio));
        canvas.height = Math.max(1, Math.floor(window.innerHeight * ratio));
        if (ctx) ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    };

    const update = (): void => {
        const accelerate = keys.has('ArrowUp') || keys.has('KeyW');
        const reverse = keys.has('ArrowDown') || keys.has('KeyS');
        const left = keys.has('ArrowLeft') || keys.has('KeyA');
        const right = keys.has('ArrowRight') || keys.has('KeyD');
        const brake = keys.has('Space');
        if (accelerate) state.speed = Math.min(430, state.speed + 250 * fixedStep);
        else if (reverse) state.speed = Math.max(-110, state.speed - 180 * fixedStep);
        else state.speed *= Math.pow(0.985, fixedStep * 60);
        if (brake) state.speed *= Math.pow(0.91, fixedStep * 60);
        const steer = (right ? 1 : 0) - (left ? 1 : 0);
        const steeringGrip = Math.min(1, Math.abs(state.speed) / 95);
        state.heading += steer * steeringGrip * fixedStep * (state.speed >= 0 ? 2.1 : -1.5);
        state.x += Math.sin(state.heading) * state.speed * fixedStep;
        state.y -= Math.cos(state.heading) * state.speed * fixedStep;
        const normalized = (state.x * state.x) / (roadRadiusX * roadRadiusX) + (state.y * state.y) / (roadRadiusY * roadRadiusY);
        if (normalized > 1.23) state.speed *= 0.94;
        state.distance += Math.abs(state.speed) * fixedStep;
        frame++;
    };

    const draw = (): void => {
        const width = window.innerWidth;
        const height = window.innerHeight;
        ctx!.clearRect(0, 0, width, height);
        ctx!.fillStyle = '#234c35';
        ctx!.fillRect(0, 0, width, height);
        ctx!.save();
        ctx!.translate(width / 2 - state.x, height / 2 - state.y);
        ctx!.fillStyle = '#59636b';
        ctx!.beginPath();
        ctx!.ellipse(0, 0, roadRadiusX, roadRadiusY, 0, 0, Math.PI * 2);
        ctx!.fill();
        ctx!.strokeStyle = '#e9e4d0';
        ctx!.lineWidth = 5;
        ctx!.stroke();
        ctx!.strokeStyle = '#f6d66b';
        ctx!.lineWidth = 3;
        ctx!.setLineDash([24, 20]);
        ctx!.beginPath();
        ctx!.ellipse(0, 0, roadRadiusX - 42, roadRadiusY - 42, 0, 0, Math.PI * 2);
        ctx!.stroke();
        ctx!.setLineDash([]);
        ctx!.fillStyle = '#173a29';
        ctx!.beginPath();
        ctx!.ellipse(0, 0, roadRadiusX - 88, roadRadiusY - 88, 0, 0, Math.PI * 2);
        ctx!.fill();
        ctx!.fillStyle = '#fff';
        ctx!.fillRect(-7, -roadRadiusY + 6, 14, 24);
        ctx!.save();
        ctx!.translate(state.x, state.y);
        ctx!.rotate(state.heading);
        ctx!.fillStyle = '#161b22';
        ctx!.fillRect(-15, -22, 8, 14);
        ctx!.fillRect(7, -22, 8, 14);
        ctx!.fillRect(-15, 8, 8, 14);
        ctx!.fillRect(7, 8, 8, 14);
        ctx!.fillStyle = '#ff7849';
        ctx!.beginPath();
        ctx!.roundRect(-12, -25, 24, 48, 7);
        ctx!.fill();
        ctx!.fillStyle = '#dff5ff';
        ctx!.fillRect(-8, -13, 16, 12);
        ctx!.fillStyle = '#ffe7a3';
        ctx!.fillRect(-8, -24, 5, 4);
        ctx!.fillRect(3, -24, 5, 4);
        ctx!.restore();
        ctx!.restore();
        ctx!.fillStyle = '#fff';
        ctx!.font = '600 18px sans-serif';
        ctx!.fillText('PRACTICE CIRCUIT', 18, height - 72);
        ctx!.font = '14px sans-serif';
        ctx!.fillText(`Speed  ${Math.round(Math.abs(state.speed) * 0.42)} km/h`, 18, height - 46);
        ctx!.fillText(`Distance  ${Math.round(state.distance)} m`, 18, height - 24);
    };

    const tick = (time: number): void => {
        if (!running) return;
        if (lastTime === 0) lastTime = time;
        accumulator += Math.min((time - lastTime) / 1000, 0.1);
        lastTime = time;
        while (accumulator >= fixedStep) {
            update();
            accumulator -= fixedStep;
        }
        draw();
        animation = window.requestAnimationFrame(tick);
    };

    const stop = (): void => {
        running = false;
        window.cancelAnimationFrame(animation);
        overlay.style.display = 'none';
        launch.focus();
    };

    const start = (): void => {
        overlay.style.display = 'block';
        resize();
        state.x = 0;
        state.y = -260;
        state.heading = 0;
        state.speed = 0;
        state.distance = 0;
        frame = 0;
        accumulator = 0;
        lastTime = 0;
        running = true;
        draw();
        animation = window.requestAnimationFrame(tick);
    };

    launch.addEventListener('click', start);
    close.addEventListener('click', stop);
    window.addEventListener('resize', resize);
    window.addEventListener('keydown', (event: KeyboardEvent) => {
        if (!running) return;
        if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space'].includes(event.code))
            event.preventDefault();
        if (event.code === 'Escape') stop();
        else keys.add(event.code);
    });
    window.addEventListener('keyup', (event: KeyboardEvent) => keys.delete(event.code));
    window.addEventListener('blur', () => keys.clear());
}
