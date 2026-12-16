package mcvalidate;

import java.io.PrintStream;
import java.nio.file.*;
import java.util.*;
import java.util.function.*;

/**
 * Version-specific adapter for the stock 1.20.1 GameTest server. We bind only public
 * game APIs at runtime. The archive is neither modified nor placed on the compiler path.
 * The game, its mapping files and its assets stay outside the project.
 */
public final class Field {
    static final PrintStream out = System.out;

    static Class<?> c(String name) throws Exception {
        return Class.forName(name);
    }

    static Object call(Object ref, String cls, String m, Class<?>[] sig, Object... argv) throws Exception {
        return c(cls).getMethod(m, sig).invoke(ref, argv);
    }

    static Object call(Object ref, String cls, String m) throws Exception {
        return call(ref, cls, m, new Class<?>[0]);
    }

    static Object pos(int x, int y, int z) throws Exception {
        return c("gu").getConstructor(int.class, int.class, int.class).newInstance(x, y, z);
    }
    static Object repo;
    static String[] inputs;

    public static void main(String[] args) throws Exception {
        inputs = args;
        // Detect the version and bootstrap the built-in registry.
        call(null, "aa", "a");
        call(null, "acs", "a");
        Object storage = call(null, "dyy", "b", new Class<?>[]{Path.class}, Path.of("/tmp/levels"));
        Object access = call(storage, "dyy", "d", new Class<?>[]{String.class}, "test");
        repo = call(null, "akl", "a", new Class<?>[]{Path.class}, Path.of("/packs"));
        Object task = c("qi").getConstructor(String.class, String.class, String.class, int.class, long.class, boolean.class, Consumer.class)
        .newInstance("field", "field.import", "bastion/blocks/air", 1200000, 0L, true, (Consumer<Object>)(h -> {
            try {
                new Field().run(h);
            } catch (Throwable e) {
                fail(e);
            }
        }));
        Object batch = c("pm").getConstructor(String.class, Collection.class, Consumer.class, Consumer.class)
        .newInstance("field", List.of(task), null, null);
        Function<Thread, Object> start = t -> {
            try {
                Object game = call(null, "pw", "a", new Class<?>[]{Thread.class, c("dyy$c"), c("aki"), Collection.class, c("gu")}, t, access, repo, List.of(batch), pos(0, 80, 0));
                // Schedule GameTestTicker explicitly on the vanilla server thread.
                Object ticker = c("px").getField("a").get(null);
                call(game, mc, "b", new Class<?>[]{Runnable.class}, (Runnable)() -> {
                    try {
                        call(ticker, "px", "b");
                    } catch (Exception e) {
                        fail(e);
                    }
                });
                return game;
            }
            catch (Exception e) {
                throw new RuntimeException(e);
            }
        };
        call(null, "net.minecraft.server.MinecraftServer", "a", new Class<?>[]{Function.class}, start);
    }

    static void fail(Throwable e) {
        e.printStackTrace(out);
        System.exit(1);
    }
    Object level, helper, server;
    static final String mc = "net.minecraft.server.MinecraftServer";

    int command(String cmd) throws Exception {
        Object source = call(server, mc, "aD");
        return (int) call(call(server, mc, "aC"), "dt", "a", new Class<?>[]{c("ds"), String.class}, source, cmd);
    }

    record P(int x, int y, int z) {
        public String toString() {
            return x + "," + y + "," + z;
        }
    }
    record Cell(P p, int state) {}
    static final String E = "bfj";
    final Class<?> posClass = c("gu");
    final Class<?> stateClass = c("dcb");
    final Class<?> vecClass = c("eei");
    final Class<?> boxClass = c("eed");
    final java.lang.reflect.Constructor<?> xyz = posClass.getConstructor(int.class, int.class, int.class);
    final java.lang.reflect.Method getState = c("cmm").getMethod("a_", posClass);
    final java.lang.reflect.Method getText = c("fg").getMethod("a", stateClass);
    final java.lang.reflect.Method survives = c("dca$a").getMethod("a", c("cmp"), posClass);
    final java.lang.reflect.Method shape = stateClass.getMethod("k", c("cls"), posClass);
    final java.lang.reflect.Method toBoxes = c("efb").getMethod("d");
    final java.lang.reflect.Field[] coords = new java.lang.reflect.Field[6];
    final IdentityHashMap<Object, String> names = new IdentityHashMap<>();
    Object avatar;
    P anchor;
    int ox, oy, oz;
    int i = - 1;
    long started;
    int startTick;
    String fn;
    String[] palette;
    Cell[] cells;
    P[][] routes;
    final Set<P> dryRoute = new HashSet<>();
    final Lights lights = Boolean.getBoolean("pg.lighting") ? new Lights() : null;

    Field() throws Exception {
        for (int k = 0; k < 6; k++) coords[k] = boxClass.getField("abcdef".substring(k, k + 1));
    }

    void run(Object h) throws Exception {
        helper = h;
        level = call(h, "pq", "a");
        server = call(level, "aif", "n");
        out.println("BOOT " + level + " listed=" + call(repo, "aki", "b") + " selected=" + call(repo, "aki", "d"));
        if (inputs[0].equals("--supports")) supports();
        else next();
    }

    int tick() throws Exception {
        return (int) call(server, mc, "ag");
    }

    int[] nums(java.io.BufferedReader r) throws Exception {
        return Arrays.stream(r.readLine().split(" ")).mapToInt(Integer::parseInt).toArray();
    }

    P point(java.io.BufferedReader r) throws Exception {
        int[] p = nums(r);
        return new P(p[0], p[1], p[2]);
    }

    int count(java.io.BufferedReader r) throws Exception {
        return Integer.parseInt(r.readLine());
    }

    Object gp(P p) throws Exception {
        return xyz.newInstance(p.x + ox, p.y + oy, p.z + oz);
    }

    Object block(P p) throws Exception {
        return getState.invoke(level, gp(p));
    }

    String text(Object state) throws Exception {
        String s = names.get(state);
        if (s != null) return s;
        s = (String) getText.invoke(null, state);
        int j = s.indexOf('[');
        if (j >= 0) {
            String[] props = s.substring(j + 1, s.length() - 1).split(",");
            Arrays.sort(props);
            s = s.substring(0, j + 1) + String.join(",", props) + "]";
        }
        names.put(state, s);
        return s;
    }

    interface Task {
        void go() throws Exception;
    }

    void after(long ticks, Task task) throws Exception {
        call(helper, "pq", "b", new Class<?>[]{long.class, Runnable.class}, ticks, (Runnable)() -> {
            try {
                task.go();
            } catch (Throwable e) {
                fail(e);
            }
        });
    }
    int x0, x1, z0, z1;

    void chunks(boolean on) throws Exception {
        for (int x = x0; x <= x1; x++) for (int z = z0; z <= z1; z++) {
            call(level, "aif", "a", new Class<?>[]{int.class, int.class, boolean.class}, x, z, on);
            if (on) call(level, "cmm", "d", new Class<?>[]{int.class, int.class}, x, z);
        }
    }

    void next() throws Exception {
        i++;
        if (i == inputs.length) {
            out.println("FINISHED " + i);
            call(helper, "pq", "g");
            return;
        }
        fn = inputs[i].replace(".zip", "");
        started = System.nanoTime();
        P min, max;
        try (java.io.BufferedReader r = Files.newBufferedReader(Path.of("/classes/" + i + ".manifest"))) {
            anchor = point(r);
            min = point(r);
            max = point(r);
            palette = new String[count(r)];
            for (int j = 0; j<palette.length; j++) palette[j] = r.readLine();
            cells = new Cell[count(r)];
            for (int j = 0; j<cells.length; j++) {
                int[] v = nums(r);
                cells[j] = new Cell(new P(v[0], v[1], v[2]), v[3]);
            }
            routes = new P[count(r)][];
            for (int j = 0; j<routes.length; j++) {
                routes[j] = new P[count(r)];
                for (int k = 0; k<routes[j].length; k++) routes[j][k] = point(r);
            }
        }
        dryRoute.clear();
        for (P[] route : routes) Collections.addAll(dryRoute, route);
        for (Cell cell : cells) dryRoute.remove(cell.p);
        int ax = 224 + 512*(i%3), az = 224 + 512*(i/3), ay = 64;
        if (Boolean.getBoolean("pg.ground")) {
            call(level, "cmm", "d", new Class<?>[]{int.class, int.class}, ax>>4, az>>4);
            ay = (int) call(level, "cmm", "a", new Class<?>[]{c("dhk$a"), int.class, int.class}, c("dhk$a").getField("b").get(null), ax, az);
            out.println("GROUND " + fn + " surface=" + ay + " below=" + text(getState.invoke(level, pos(ax, ay - 1, az))));
        }
        ox = ax - anchor.x;
        oy = ay - anchor.y;
        oz = az - anchor.z;
        if (max.y + oy >= 320 || max.x - min.x >= 400 || max.z - min.z >= 400) throw new IllegalStateException("out of range");
        int margin = lights == null ? 1 : 15;
        x0 = (min.x + ox - margin)>>4;
        z0 = (min.z + oz - margin)>>4;
        x1 = (max.x + ox + margin)>>4;
        z1 = (max.z + oz + margin)>>4;
        out.println("START " + fn + " cells=" + cells.length + " bounds=" + min + ".." + max + " anchor=" + anchor
                + " world=" + ax + "," + ay + "," + az + " chunks=" + (1 + x1 - x0)*(1 + z1 - z0)
                + " controller=playerTick closed=" + Boolean.getBoolean("pg.closed"));
        chunks(true);
        for (Cell cell:cells) if (!text(block(cell.p)).equals("minecraft:air")) throw new IllegalStateException("area not empty "
                + cell.p);
        startTick = tick();
        // The pack's own /function executes all template placements. Do not write the PGAR into the level.
        int result = command("execute positioned " + ax + " " + ay + " " + az + " run function " + fn + ":place");
        out.println("PLACED " + fn + " result=" + result);
        if (result <= 0) throw new IllegalStateException("no placement");
        inspect();
        if (lights != null) after(140, () -> lights.prepare(min, max));
        after(160, () -> {
            inspect();
            if (lights != null) lights.check();
            else walk(0);
        });
    }

    static String blockId(String name) {
        int j = name.indexOf('[');
        return j < 0?name:name.substring(0, j);
    }

    void inspect() throws Exception {
        int missing = 0, changed = 0, props = 0, unstable = 0;
        Map<String, Integer> diffs = new TreeMap<>();
        Map<String, String> example = new TreeMap<>();
        for (Cell cell:cells) {
            P p = cell.p;
            Object here = gp(p), state = getState.invoke(level, here);
            String want = palette[cell.state], have = text(state);
            String kind = null;
            if (!have.equals(want)) {
                if (have.equals("minecraft:air")) {
                    missing++;
                    kind = "air";
                }
                else if (!blockId(want).equals(blockId(have))) {
                    changed++;
                    kind = "replace";
                }
                else {
                    props++;
                    kind = "props";
                }
                String key = kind + " " + blockId(want) + "->" + blockId(have);
                diffs.merge(key, 1, Integer::sum);
                example.putIfAbsent(key, p + " " + want + " => " + have);
            }
            if (!(boolean) survives.invoke(state, level, here)) {
                unstable++;
                String key = "unsupported " + blockId(have);
                diffs.merge(key, 1, Integer::sum);
                example.putIfAbsent(key, p + " " + have);
            }
        }
        out.println("GRID " + fn + " tick=" + (tick() - startTick) + " total=" + cells.length + " absent="
                + missing + " changed=" + changed + " props=" + props + " unstable=" + unstable);
        diffs.forEach((key, n) -> out.println("DIFF " + fn + " " + n + " " + key + " " + example.get(key)));
    }

    // Raw channel values from the vanilla server. Sky access is independent of
    // time-of-day shading. Do not approximate or inject light into the world.
    final class Lights {
        final Object sky = c("cmv").getField("a").get(null);
        final Object blockLayer = c("cmv").getField("b").get(null);
        final java.lang.reflect.Method brightness = c("clp").getMethod("a", c("cmv"), posClass);
        final java.lang.reflect.Method emission = c("dca$a").getMethod("h");
        final LinkedHashMap<P, String> sites = new LinkedHashMap<>();
        final List<String> first = new ArrayList<>();
        final List<String> previous = new ArrayList<>();
        int sources, stable;

        Lights() throws Exception {}

        String levels(Object at) throws Exception {
            return brightness.invoke(level, blockLayer, at) + " " + brightness.invoke(level, sky, at);
        }

        void prepare(P min, P max) throws Exception {
            if (tick() - startTick != 140) throw new IllegalStateException("lighting baseline tick");
            sites.clear();
            first.clear();
            // A deterministic perimeter, measured at head level above the original base.
            for (int d : new int[]{1, 6, 14}) {
                for (int x = min.x; x <= max.x; x += 8) {
                    sites.put(new P(x, min.y + 1, min.z - d), "edge" + d);
                    sites.put(new P(x, min.y + 1, max.z + d), "edge" + d);
                }
                for (int z = min.z; z <= max.z; z += 8) {
                    sites.put(new P(min.x - d, min.y + 1, z), "edge" + d);
                    sites.put(new P(max.x + d, min.y + 1, z), "edge" + d);
                }
            }
            for (P[] path : routes) {
                int stride = 1 + (path.length - 1) / 512;
                for (int j = 0; j < path.length; j += stride) {
                    P p = path[j];
                    for (int d : new int[]{-2, 2}) {
                        sites.putIfAbsent(new P(p.x + d, p.y + 1, p.z), "near");
                        sites.putIfAbsent(new P(p.x, p.y + 1, p.z + d), "near");
                    }
                }
            }
            // Stratify by actual emission, not by the model's prediction. Include
            // dark/opaque neighbours as well as air. Never write these test cells.
            List<P> lit = new ArrayList<>();
            for (Cell cell : cells) if ((int) emission.invoke(block(cell.p)) > 0) lit.add(cell.p);
            sources = lit.size();
            int interval = 1 + Math.max(0, sources - 1) / 256;
            for (int j = 0; j < sources; j += interval) {
                P p = lit.get(j);
                sites.put(p, "source");
                for (int d : new int[]{-1, 1}) {
                    sites.putIfAbsent(new P(p.x + d, p.y, p.z), "adjacent");
                    sites.putIfAbsent(new P(p.x, p.y, p.z + d), "adjacent");
                    if (p.y + d >= min.y) sites.putIfAbsent(new P(p.x, p.y + d, p.z), "adjacent");
                }
            }
            for (P p : sites.keySet()) first.add(levels(gp(p)));
            previous.clear();
            previous.addAll(first);
            stable = 0;
        }

        // GameTestServer can advance several hundred ticks before the asynchronous
        // light queue catches up. Log the changes and fail closed if it never settles.
        void check() throws Exception {
            int elapsed = tick() - startTick;
            int n = 0, changed = 0, dim = 0;
            for (P p : sites.keySet()) {
                Object at = gp(p);
                String current = levels(at);
                if (!previous.set(n++, current).equals(current)) changed++;
                if ((int) brightness.invoke(level, blockLayer, at) < (int) emission.invoke(getState.invoke(level, at))) dim++;
            }
            stable = changed == 0 && dim == 0 ? stable + 1 : 0;
            out.println("LIGHT_STEP " + fn + " tick=" + elapsed + " changed=" + changed + " dim=" + dim);
            if (elapsed < 240 || stable < 3) {
                if (elapsed >= 1040) throw new IllegalStateException("native light observations did not stabilize");
                after(20, this::check);
                return;
            }
            out.println("LIGHTS " + fn + " schema=2 baseline=140 tick=" + elapsed + " points=" + sites.size()
                    + " sources=" + sources);
            n = 0;
            for (Map.Entry<P, String> site : sites.entrySet()) {
                sample(site.getKey(), site.getValue(), n, first.get(n));
                n++;
            }
            walk(0);
        }

        void sample(P p, String kind, int index, String before) throws Exception {
            Object at = gp(p), state = getState.invoke(level, at);
            out.println("LIGHT " + fn + " " + kind + " " + index + " " + (tick() - startTick) + " "
                    + p + " " + levels(at) + " " + emission.invoke(state) + " " + text(state) + " " + before);
        }

        void player(int dir, int step, int length, boolean passed) throws Exception {
            // Keep the last arrival and sample every step up to 2,048 per leg.
            int stride = 1 + (length - 1) / 2048;
            if (step != length && step % stride != 0) return;
            if (!passed) {
                out.println("LIGHT_MISS " + fn + " dir=" + dir + " step=" + step + " tick=" + (tick() - startTick));
                return;
            }
            int x = (int)Math.floor(vx()), z = (int)Math.floor(vz());
            sample(new P(x, (int)Math.floor(vy()), z), "feet" + dir, step, "- -");
            sample(new P(x, (int)Math.floor(coord("dr") - oy), z), "eyes" + dir, step, "- -");
        }
    }

    double coord(String name) throws Exception {
        return (double) call(avatar, E, name);
    }

    double vx() throws Exception {
        return coord("dn") - ox;
    }

    double vy() throws Exception {
        return coord("dp") - oy;
    }

    double vz() throws Exception {
        return coord("dt") - oz;
    }

    boolean grounded() throws Exception {
        return (boolean) call(avatar, E, "ay");
    }

    void velocity(double x, double y, double z) throws Exception {
        call(avatar, E, "o", new Class<?>[]{double.class, double.class, double.class}, x, y, z);
    }

    void warp(P p, double y) throws Exception {
        call(avatar, E, "e", new Class<?>[]{double.class, double.class, double.class}, p.x + ox + .5, y + oy, p.z + oz + .5);
        velocity(0, 0, 0);
        call(avatar, E, "c", new Class<?>[]{boolean.class}, true);
    }

    boolean free() throws Exception {
        return (boolean) call(level, "clw", "a", new Class<?>[]{c(E), boxClass}, avatar, call(avatar, E, "cE"));
    }

    double surface(P p) throws Exception {
        double y = -1e6;
        for (int h = p.y - 1; h <= p.y; h++) {
            Object at = gp(new P(p.x, h, p.z));
            Object state = getState.invoke(level, at);
            Object collision = shape.invoke(state, level, at);
            for (Object box:(List<?>) toBoxes.invoke(collision)) {
                if (coords[0].getDouble(box) >= .8 || coords[3].getDouble(box) <= .2 || coords[2].getDouble(box) >= .8 || coords[5].getDouble(box) <= .2) continue;
                double top = h + coords[4].getDouble(box);
                if (top <= p.y + .125) y = Math.max(y, top);
            }
        }
        return y;
    }

    static double clamp(double d) {
        return Math.max( -.2, Math.min(.2, d));
    }

    void walk(int direction) throws Exception {
        if (direction == routes.length) {
            if (Boolean.getBoolean("pg.interactions")) menus.sample();
            chunks(false);
            out.println("DONE " + fn + " elapsed_ms=" + (System.nanoTime() - started)/1000000);
            after(1, this::next);
            return;
        }
        avatar = call(helper, "pq", "c");
        Walk run = new Walk(direction);
        run.start();
    }
    // One independent mock survival player per direction. Horizontal steering is scripted.
    // Jumping, vertical speed, collision resolution and door actions are handled by the game.
    final class Walk {
        final int direction;
        final P[] path;
        final double[] floors;
        final Set<P> opened = new LinkedHashSet<>();
        int bad, blocked, flooded, jumps, motionFrames, firstTick;
        int k = 1, frame = 0;
        String firstHead = null;
        Walk(int dir) {
            direction = dir;
            path = routes[dir];
            floors = new double[path.length];
        }
        void start() throws Exception {
            for (int j = 0; j<path.length; j++) {
                P p = path[j];
                String feet = text(block(p));
                if (dryRoute.contains(p) && Set.of("minecraft:water", "minecraft:lava", "minecraft:bubble_column")
                        .contains(blockId(feet))) {
                    if (flooded++ < 10) out.println("FLOODED " + fn + " dir=" + direction + " step=" + j
                            + " p=" + p + " feet=" + feet);
                }
                double y = surface(p);
                floors[j] = y< -1e5?p.y:y;
                warp(p, floors[j]);
                if (y< -1e5 || !free()) {
                    if (bad++ < 10) out.println("BAD_STAND " + fn + " dir=" + direction + " step=" + j + " p=" + p + " y=" + y
                            + " feet=" + text(block(p)) + " support=" + text(block(new P(p.x, p.y - 1, p.z))));
                }
            }
            warp(path[0], floors[0]);
            firstTick = tick();
            if (Boolean.getBoolean("pg.ticked")) after(1, this::tickOnce);
            else {
                while (k<path.length) advance();
                finish();
            }
        }
        void tickOnce() throws Exception {
            if (k<path.length) advance();
            if (k<path.length) after(1, this::tickOnce);
            else {
                if (tick() - firstTick != motionFrames) throw new IllegalStateException("expected one motion per world tick");
                finish();
            }
        }
        void advance() throws Exception {
            P p = path[k];
            double y = floors[k];
            if (frame == 0) {
                firstHead = null;
                if (!Boolean.getBoolean("pg.closed")) {
                    if (useDoor(path[k - 1], p, true)) opened.add(path[k - 1]);
                    if (useDoor(p, path[k - 1], true)) opened.add(p);
                }
                if (y - floors[k - 1]>.6) {
                    jumps++;
                    call(avatar, "byo", "eW");
                }
            }
            double dx = p.x + .5 - vx(), dz = p.z + .5 - vz();
            Object v = call(avatar, E, "dl");
            double dy = v.getClass().getField("d").getDouble(v);
            velocity(clamp(dx), dy, clamp(dz));
            // The mock is never spawned into the entity tracker. Call Player.tick once to
            // advance its physics, including fluid contact and currents between cells.
            call(avatar, "byo", "l");
            frame++;
            motionFrames++;
            // A jump can hit a low ceiling, then land and spend the remaining
            // frames against the next riser. Retain the first upward head contact
            // for diagnosis without repeating a move or changing the success test.
            if (dy > 0 && firstHead == null && blocked < 20) {
                String hit = contact();
                if (hit.contains("head@")) firstHead = " headFrame=" + frame + " headTouch=" + hit;
            }
            // Allow sub-pixel steering drift in currents. The entire footprint still
            // has 0.18 blocks of clearance from the cell boundary in both axes.
            boolean arrived = Math.abs(vx() - (p.x + .5)) < .02 && Math.abs(vz() - (p.z + .5)) < .02
                    && Math.abs(vy() - y) < .001 && grounded();
            if (!arrived && frame < 60 && vy() >= y - 2) return;
            boolean passed = arrived && free();
            if (lights != null) lights.player(direction, k, path.length - 1, passed);
            if (!passed) {
                if (blocked++ < 20) out.println("BLOCKED " + fn + " dir=" + direction + " step=" + k + " from="
                        + path[k - 1] + " to=" + p + " floor=" + floors[k - 1] + "->" + y + " got=" + vx() + "," + vy()
                        + "," + vz() + " onGround=" + grounded() + " free=" + free() + " target=" + text(block(p))
                        + " support=" + text(block(new P(p.x, p.y - 1, p.z))) + " touch=" + contact()
                        + (firstHead == null ? "" : firstHead));
                // Continue diagnostics beyond this point. A single failed step invalidates the entire direction.
                warp(p, y);
            }
            if (opened.remove(path[k - 1])) useDoor(path[k - 1], p, false);
            frame = 0;
            k++;
        }
        void finish() throws Exception {
            out.println("WALK " + fn + " dir=" + direction + " steps=" + (path.length - 1) + " jumps=" + jumps
                    + " invalidStand=" + bad + " blocked=" + blocked + " flooded=" + flooded
                    + " frames=" + motionFrames + " ticks="
                    + (tick() - firstTick) + " hp=" + call(avatar, "bfz", "er"));
            walk(direction + 1);
        }
    }
    // Query vanilla state support in a real, disposable game section. Restore on exit;
    // state matrix avoids ticking invalid support combinations or simulating any buildings.
    void supports() throws Exception {
        Map<String, Object> states = new TreeMap<>(), defaults = new HashMap<>();
        for (Object st:(Iterable<?>) c("cpn").getField("o").get(null)) {
            String full = text(st).replace("minecraft:", "");
            states.put(full, st);
            Object block = call(st, "dcb", "b");
            Object normal = call(block, "cpn", "n");
            if (st == normal) defaults.put(blockId(full), st);
        }
        if (states.size() != 24135) throw new IllegalStateException("wrong registry " + states.size());
        int x = 35, y = 53, z = 35;
        Object chunk = call(level, "cmm", "d", new Class<?>[]{int.class, int.class}, x>>4, z>>4);
        int index = (int) call(level, "cmo", "e", new Class<?>[]{int.class}, y);
        Object sec = call(chunk, "ddx", "b", new Class<?>[]{int.class}, index);
        java.lang.reflect.Method set = c("dej").getMethod("a", int.class, int.class, int.class, stateClass);
        Object center = pos(x, y, z), old = getState.invoke(level, center), top = pos(x, y
                + 1, z), bottom = pos(x, y - 1, z), north = pos(x, y, z - 1);
        Object air = defaults.get("air");
        if (old != air) throw new IllegalStateException("expected empty section");
        // 0..29 and 42..44 stand above the sample. 30..32 hang below it.
        // 33..41 face north, with the supporting state to their south.
        String[] names = {
            "lantern", "soul_lantern", "candle", "flower_pot", "potted_fern", "torch", "soul_torch",
            "redstone_torch", "oak_sign", "dandelion", "poppy", "grass", "fern", "tall_grass",
            "sunflower", "azalea", "flowering_azalea", "oak_sapling", "bamboo", "sugar_cane",
            "moss_carpet", "red_carpet", "white_banner", "dead_bush", "lily_of_the_valley", "peony",
            "wither_rose", "sand", "gravel", "anvil", "lantern[hanging=true,waterlogged=false]",
            "soul_lantern[hanging=true,waterlogged=false]", "oak_hanging_sign", "wall_torch",
            "soul_wall_torch", "redstone_wall_torch", "oak_wall_sign", "white_wall_banner", "ladder",
            "tripwire_hook", "stone_button[face=wall,facing=north,powered=false]",
            "lever[face=wall,facing=north,powered=false]", "oak_door", "iron_door",
            "stone_pressure_plate",
        };
        Object[] plants = new Object[names.length], positions = new Object[names.length];
        for (int j = 0; j<names.length; j++) {
            Object target = names[j].contains("[")?states.get(names[j]):defaults.get(names[j]);
            if (target == null) throw new IllegalArgumentException(names[j]);
            plants[j] = target;
            positions[j] = j < 30 || j >= 42 ?top:j < 33?bottom:north;
            out.println("TARGET " + j + " " + names[j] + " " + text(target) + " "
                    + (positions[j] == top?"below":positions[j] == bottom?"above":"south"));
        }
        // Keep this independent of the pinned 45-column table. Here the sampled state
        // is always directly above the tested block, either covering it or holding it up.
        String[] covers = {
            "dirt_path", "farmland", "hanging_roots", "spore_blossom", "cave_vines",
            "cave_vines_plant", "weeping_vines", "weeping_vines_plant",
            "pointed_dripstone[thickness=tip,vertical_direction=down,waterlogged=false]",
            "bell[attachment=ceiling,facing=north,powered=false]",
            "stone_button[face=ceiling,facing=north,powered=false]",
            "lever[face=ceiling,facing=north,powered=false]",
            "oak_hanging_sign[attached=true,rotation=0,waterlogged=false]",
            "lantern[hanging=true,waterlogged=false]", "oak_hanging_sign"
        };
        Object[] under = new Object[covers.length];
        for (int j = 0; j < covers.length; j++) {
            String label = covers[j];
            under[j] = Objects.requireNonNull(label.contains("[") ? states.get(label) : defaults.get(label), label);
            out.println("COVER_TARGET " + j + " " + label + " " + text(under[j]));
        }
        java.lang.reflect.Method free = c("csf").getMethod("h", stateClass);
        // Keep the section non-empty while sampling cave_air and void_air, or the empty-section fast path yields air.
        Object saved = set.invoke(sec, 13, 13, 13, defaults.get("stone"));
        int n = 0;
        Object[] sidePos = {north, pos(x + 1, y, z), pos(x, y, z + 1), pos(x - 1, y, z)};
        Object[] sides = new Object[4];
        String[] cardinal = {"north", "east", "south", "west"};
        for (int dir = 0; dir < 4; dir++) sides[dir] = Objects.requireNonNull(states.get("wall_torch[facing=" + cardinal[dir] + "]"));
        Set<String> gravityTypes = new TreeSet<>();
        Class<?> falling = c("csf");
        try {
            for (Map.Entry<String, Object> entry:states.entrySet()) {
                Object state = entry.getValue();
                set.invoke(sec, x&15, y&15, z&15, state);
                if (getState.invoke(level, center) != state) throw new IllegalStateException("mismatched state "
                        + text(state) + " versus " + text(getState.invoke(level, center)));
                StringBuilder line = new StringBuilder("SUPPORT ").append(entry.getKey()).append(' ');
                for (int j = 0; j<names.length; j++) line.append((boolean) survives.invoke(plants[j], level, positions[j])?'1':'0');
                line.append((boolean) free.invoke(null, state)?'0':'1');
                out.println(line);
                if (falling.isInstance(call(state, "dcb", "b"))) gravityTypes.add(blockId(entry.getKey()));
                StringBuilder side = new StringBuilder("SIDES ").append(entry.getKey()).append(' ');
                for (int dir = 0; dir < 4; dir++) side.append((boolean) survives.invoke(sides[dir], level, sidePos[dir])?'1':'0');
                out.println(side);
                StringBuilder cover = new StringBuilder("COVER ").append(entry.getKey()).append(' ');
                for (Object target : under) {
                    cover.append((boolean) survives.invoke(target, level, bottom) ? '1' : '0');
                }
                out.println(cover);
                boolean blocks = (boolean) call(state, "dcb", "g", new Class<?>[]{c("cls"), posClass}, level, center);
                boolean denied = (boolean) call(null, "cqp", "a", new Class<?>[]{c("cmn"), posClass}, level, bottom);
                if (blocks != denied) throw new IllegalStateException("unexpected difference " + entry.getKey());
                out.println("LID " + entry.getKey() + " " + (denied ? 1 : 0));
                collision(entry.getKey(), state, center);
                n++;
            }
        } finally {
            set.invoke(sec, x&15, y&15, z&15, old);
            set.invoke(sec, 13, 13, 13, saved);
        }
        out.println("FALLING " + String.join(",", gravityTypes));
        out.println("MATRIX " + n + " targets=" + names.length + " gravity=1");
        call(helper, "pq", "g");
    }

    record Box(double x0, double y0, double z0, double x1, double y1, double z1) {
        boolean overlaps(double left, double back, double right, double front) {
            return x0 < right && x1 > left && z0 < front && z1 > back;
        }
    }

    Box bounds(Object box, double dx, double dy, double dz) throws Exception {
        return new Box(coords[0].getDouble(box) + dx, coords[1].getDouble(box) + dy,
                coords[2].getDouble(box) + dz, coords[3].getDouble(box) + dx,
                coords[4].getDouble(box) + dy, coords[5].getDouble(box) + dz);
    }

    // A target can be air even when an overhang stops a jumping player. Report the
    // nearby static shapes touching the final body box without altering its motion.
    String contact() throws Exception {
        Box body = bounds(call(avatar, E, "cE"), -ox, -oy, -oz);
        Set<String> hits = new LinkedHashSet<>();
        double eps = 1e-5;
        for (int x = (int) Math.floor(body.x0) - 1; x <= body.x1 + 1; x++)
            for (int z = (int) Math.floor(body.z0) - 1; z <= body.z1 + 1; z++)
                for (int y = (int) Math.floor(body.y0) - 1; y <= body.y1 + 1; y++) {
                    P p = new P(x, y, z);
                    Object at = gp(p), state = getState.invoke(level, at);
                    for (Object piece : (List<?>) toBoxes.invoke(shape.invoke(state, level, at))) {
                        Box b = bounds(piece, x, y, z);
                        double overlapX = Math.min(b.x1, body.x1) - Math.max(b.x0, body.x0);
                        double overlapZ = Math.min(b.z1, body.z1) - Math.max(b.z0, body.z0);
                        double overlapY = Math.min(b.y1, body.y1) - Math.max(b.y0, body.y0);
                        if (overlapY > eps && Math.abs(Math.min(overlapX, overlapZ)) < eps) {
                            hits.add("side@" + p + ":" + text(state));
                        }
                        if (overlapX > eps && overlapZ > eps && Math.abs(body.y1 - b.y0) < eps) {
                            hits.add("head@" + p + ":" + text(state));
                        }
                    }
                }
        return hits.isEmpty() ? "none" : String.join("|", hits);
    }

    // A point probe would misclassify thin shapes. Use the swept volume of a 0.6-wide
    // player's feet moving between adjacent cell centers, one cardinal axis at a time.
    static double peak(List<Box> boxes, double dx, double dz) {
        double top = -1;
        for (Box b : boxes) {
            if (b.overlaps(.2 + Math.min(0, dx), .2 + Math.min(0, dz),
                    .8 + Math.max(0, dx), .8 + Math.max(0, dz))) top = Math.max(top, b.y1);
        }
        return top;
    }

    // Split the requested square at every intersecting face. Each resulting rectangle
    // is either entirely covered at the selected height, or has no such support.
    static int plane(List<Box> boxes, double top, double edge) {
        if (top < 0) return 0;
        double limit = 1 - edge;
        TreeSet<Double> xs = new TreeSet<>(List.of(edge, limit));
        TreeSet<Double> zs = new TreeSet<>(List.of(edge, limit));
        for (Box b : boxes) {
            if (!b.overlaps(edge, edge, limit, limit)) continue;
            if (b.y1 > top) return 0;
            if (b.y1 < top) continue;
            xs.add(Math.max(edge, b.x0));
            xs.add(Math.min(limit, b.x1));
            zs.add(Math.max(edge, b.z0));
            zs.add(Math.min(limit, b.z1));
        }
        for (double x : xs) for (double z : zs) {
            if (x >= limit || z >= limit) continue;
            boolean covered = false;
            for (Box b : boxes) {
                if (b.y1 == top && b.x0 <= x && x < b.x1 && b.z0 <= z && z < b.z1) {
                    covered = true;
                    break;
                }
            }
            if (!covered) return 0;
        }
        return 1;
    }

    void collision(String stateName, Object state, Object center) throws Exception {
        List<Box> boxes = new ArrayList<>();
        for (Object b : (List<?>) toBoxes.invoke(shape.invoke(state, level, center))) {
            boxes.add(bounds(b, 0, 0, 0));
        }
        double foot = peak(boxes, 0, 0), low = Double.POSITIVE_INFINITY;
        for (Box b : boxes) if (b.overlaps(.2, .2, .8, .8)) low = Math.min(low, b.y0);
        out.println("COLLISION " + stateName + " " + boxes.size() + " " + foot
                + " " + (Double.isInfinite(low) ? -1 : low)
                + " " + peak(boxes, 0, -1) + " " + peak(boxes, 1, 0)
                + " " + peak(boxes, 0, 1) + " " + peak(boxes, -1, 0)
                + " " + plane(boxes, foot, .2) + " " + plane(boxes, foot, 0));
    }

    // A separate server-side survival actor samples poses after both walks. Moving it
    // between poses is intentional and never contributes to the route result.
    final Menus menus = new Menus();
    final class Menus {
        final Set<String> kinds = Set.of("barrel", "chest", "trapped_chest", "crafting_table", "furnace",
                "smoker", "blast_furnace", "loom", "stonecutter", "smithing_table", "brewing_stand",
                "grindstone", "cartography_table");
        Object player, mode;
        record Target(String kind, P pos) {}
        record Attempt(P station, P target, double distance) {}

        void sample() throws Exception {
            if (player == null) {
                player = call(helper, "pq", "e");
                call(player, "aig", "a", new Class<?>[]{c("cmj")}, c("cmj").getField("a").get(null));
                mode = c("aig").getField("e").get(player);
            }
            if (!call(mode, "aih", "b").toString().equals("SURVIVAL")) throw new IllegalStateException("not survival");
            avatar = player;
            Set<P> stations = new LinkedHashSet<>();
            for (P[] path : routes) Collections.addAll(stations, path);
            Map<P,List<Target>> buckets = new HashMap<>();
            Map<String,Integer> counts = new TreeMap<>();
            for (Cell cell : cells) {
                String kind = blockId(palette[cell.state]).substring("minecraft:".length());
                if (!kinds.contains(kind)) continue;
                counts.merge(kind, 1, Integer::sum);
                P p = cell.p;
                P key = new P(p.x >> 3, p.y >> 3, p.z >> 3);
                buckets.computeIfAbsent(key, k -> new ArrayList<>()).add(new Target(kind, p));
            }
            out.println("SERVICES " + fn + " mode=SURVIVAL stations=" + stations.size() + " kinds=" + counts.size());
            if (counts.isEmpty()) return;
            // Keep only the nearest 64 candidate pairs per kind. A centre-distance
            // bound is just a prefilter, the actual eye-to-hit distance is checked below.
            Comparator<Attempt> nearest = Comparator.comparingDouble(Attempt::distance);
            Map<String,PriorityQueue<Attempt>> queues = new HashMap<>();
            for (String kind : counts.keySet()) queues.put(kind, new PriorityQueue<>(nearest.reversed()));
            for (P s : stations) {
                for (int x = (s.x - 6) >> 3; x <= (s.x + 6) >> 3; x++)
                for (int y = (s.y - 6) >> 3; y <= (s.y + 8) >> 3; y++)
                for (int z = (s.z - 6) >> 3; z <= (s.z + 6) >> 3; z++) {
                    for (Target target : buckets.getOrDefault(new P(x, y, z), List.of())) {
                        P p = target.pos;
                        double dx = p.x - s.x, dy = p.y - s.y - 1.12, dz = p.z - s.z;
                        double d = dx*dx + dy*dy + dz*dz;
                        PriorityQueue<Attempt> q = queues.get(target.kind);
                        if (d > 36 || (q.size() == 64 && d >= q.peek().distance)) continue;
                        if (q.size() == 64) q.remove();
                        q.add(new Attempt(s, p, d));
                    }
                }
            }
            for (String kind : counts.keySet()) {
                List<Attempt> pairs = new ArrayList<>(queues.get(kind));
                pairs.sort(nearest);
                probe(kind, counts.get(kind), pairs);
            }
        }

        Object ray(P p) throws Exception {
            Object start = vecClass.getConstructor(double.class, double.class, double.class)
                .newInstance(coord("dn"), coord("dr"), coord("dt"));
            for (double height : new double[]{.98, .90, .75, .5, .25}) {
                Object end = vecClass.getConstructor(double.class, double.class, double.class)
                    .newInstance(ox + p.x + .5, oy + p.y + height, oz + p.z + .5);
                Object clip = c("clv").getConstructor(vecClass, vecClass, c("clv$a"), c("clv$b"), c(E))
                    .newInstance(start, end, c("clv$a").getField("b").get(null), c("clv$b").getField("a").get(null), player);
                Object hit = call(level, "cls", "a", new Class<?>[]{c("clv")}, clip);
                if (call(hit, "eee", "c") == c("eeg$a").getField("b").get(null)
                        && gp(p).equals(call(hit, "eee", "a"))) return hit;
            }
            return null;
        }

        void probe(String kind, int targets, List<Attempt> pairs) throws Exception {
            int tries = 0, hits = 0;
            String outcome = pairs.isEmpty() ? "no_pair" : "no_hit";
            String evidence = "";
            for (Attempt pair : pairs) {
                tries++;
                P p = pair.target;
                double floor = surface(pair.station);
                if (floor < -100 || !blockId(text(block(p))).equals("minecraft:" + kind)) continue;
                warp(pair.station, floor);
                if (!free()) continue;
                Object hit = ray(p);
                if (hit == null) continue;
                Object contact = call(hit, "eeg", "e");
                double dx = vecClass.getField("c").getDouble(contact) - coord("dn");
                double dy = vecClass.getField("d").getDouble(contact) - coord("dr");
                double dz = vecClass.getField("e").getDouble(contact) - coord("dt");
                double reach = Math.sqrt(dx*dx + dy*dy + dz*dz);
                if (!(reach <= 4.5)) continue;
                hits++;
                Object before = c("byo").getField("bR").get(player);
                Object result = call(mode, "aih", "a", new Class<?>[]{c("aig"), c("cmm"), c("cfz"), c("bdw"), c("eee")},
                    player, level, call(player, "bfz", "eO"), c("bdw").getField("a").get(null), hit);
                Object menu = c("byo").getField("bR").get(player);
                evidence = " station=" + pair.station + " target=" + p + " reach=" + reach + " opened=" + (before != menu);
                out.println("MENU_HIT " + fn + " kind=" + kind + evidence + " result=" + result);
                if (menu == before) {
                    outcome = "no_open";
                    continue;
                }
                boolean valid = (boolean) call(menu, "cbf", "a", new Class<?>[]{c("byo")}, player);
                boolean exchange = valid && kind.equals("barrel") && transfer(p, menu);
                call(player, "aig", "q");
                boolean closed = c("byo").getField("bR").get(player) == before;
                if (!closed) throw new IllegalStateException("menu close failed");
                evidence += " valid=" + valid + " closed=" + closed + " exchange=" + exchange;
                outcome = !valid ? "invalid" : kind.equals("barrel") && !exchange ? "exchange_failed" : "passed";
                break;
            }
            out.println("ACCESS " + fn + " kind=" + kind + " targets=" + targets + " tries=" + tries
                + " hits=" + hits + " outcome=" + outcome + evidence);
        }

        // Only test empty barrels in this disposable world. Check both the player's
        // inventory and the block entity after each native SWAP click.
        boolean transfer(P p, Object menu) throws Exception {
            Object inv = call(player, "byo", "fN");
            Object barrel = call(level, "cmm", "c_", new Class<?>[]{posClass}, gp(p));
            Object empty = call(barrel, "bdq", "a", new Class<?>[]{int.class}, 0);
            if (!(boolean) call(empty, "cfz", "b")) return false;
            Object wheat = c("cgc").getField("oI").get(null);
            Object stack = c("cfz").getConstructor(c("cml")).newInstance(wheat);
            call(inv, "byn", "a", new Class<?>[]{int.class, c("cfz")}, 0, stack);
            boolean valid = true;
            for (int step = 0; step < 2; step++) {
                call(menu, "cbf", "a", new Class<?>[]{int.class, int.class, c("cbo"), c("byo")},
                    0, 0, c("cbo").getField("c").get(null), player);
                Object stored = call(barrel, "bdq", "a", new Class<?>[]{int.class}, 0);
                Object held = call(inv, "byn", "a", new Class<?>[]{int.class}, 0);
                Object want = step == 0 ? stored : held;
                valid &= wheat == call(want, "cfz", "d") && (int) call(want, "cfz", "L") == 1
                    && (boolean) call(step == 0 ? held : stored, "cfz", "b");
                out.println("EXCHANGE " + fn + " step=" + step + " valid=" + valid);
            }
            call(inv, "byn", "a", new Class<?>[]{int.class, c("cfz")}, 0, empty);
            return valid;
        }
    }

    boolean useDoor(P p, P neighbor, boolean open) throws Exception {
        Object state = block(p);
        String s = text(state);
        if (!blockId(s).endsWith("_door") || s.contains("open=" + open)) return false;
        Object at = gp(p);
        Object direction = call(null, "ha", "a", new Class<?>[]{double.class, double.class, double.class},
        (double)(neighbor.x - p.x), 0.0, (double)(neighbor.z - p.z));
        Object target = vecClass.getConstructor(double.class, double.class, double.class).newInstance(p.x + ox
                + .5, p.y + oy + .5, p.z + oz + .5);
        Object hit = c("eee").getConstructor(vecClass, c("ha"), posClass, boolean.class).newInstance(target, direction, at, false);
        Object result = call(state, "dca$a", "a", new Class<?>[]{c("cmm"), c("byo"), c("bdw"), c("eee")}, level, avatar, c("bdw").getField("a").get(null), hit);
        boolean changed = text(block(p)).contains("open=" + open);
        out.println("DOOR " + fn + " p=" + p + " requested=" + open + " changed=" + changed + " result=" + result
                + " kind=" + blockId(s));
        return changed;
    }
}
