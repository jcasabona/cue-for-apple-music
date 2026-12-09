import { type ChildProcess, spawn } from "node:child_process";

import streamDeck from "@elgato/streamdeck";

import {
	getLastRawStatus,
	parseStatusLine,
	reportStatusError,
	STATUS_LOOP_SCRIPT,
	type MusicStatus,
} from "./applescript.js";

/** Listener invoked with each new status snapshot. */
type Listener = (status: MusicStatus) => void;

/** Restart backoff bounds for the status child. */
const RESTART_MIN_MS = 1_000;
const RESTART_MAX_MS = 30_000;

/** A child that survives this long is considered healthy and resets the backoff. */
const HEALTHY_AFTER_MS = 10_000;

/** How long refresh() waits for a fresh line before giving up. */
const REFRESH_TIMEOUT_MS = 2_500;

/**
 * A single shared poller for the whole plugin.
 *
 * Every visible action subscribes to this. While at least one is subscribed, ONE long-running
 * `osascript -l JavaScript` child polls Music about once a second and writes one line per
 * poll to stderr. When the last subscriber leaves, the child is killed. If it exits
 * unexpectedly it is restarted with exponential backoff, so it can never spawn in a tight loop.
 */
class MusicPoller {
	/** Active subscribers. */
	readonly #listeners = new Set<Listener>();

	/** The status child, or undefined when stopped. */
	#child: ChildProcess | undefined;

	/** Pending restart timer. */
	#restartTimer: NodeJS.Timeout | undefined;

	/** Current restart delay. */
	#backoff = RESTART_MIN_MS;

	/** Partial stderr line carried between chunks. */
	#buffer = "";

	/** Resolvers waiting for the next status line. */
	readonly #waiters = new Set<() => void>();

	/** The most recent snapshot, replayed to new subscribers so keys render immediately. */
	#last: MusicStatus | undefined;

	/**
	 * Which fields Music last refused to report.
	 *
	 * Logged whenever it changes, because "shuffle is off" and "Music will not say whether
	 * shuffle is on" look identical once parsed, and only the second one is a bug worth
	 * chasing. This is the diagnostic: the log names exactly which reads are failing.
	 */
	#unreadable = "";

	public constructor() {
		const kill = (): void => this.#killChild();
		process.once("exit", kill);
		process.once("SIGINT", () => {
			kill();
			process.exit(0);
		});
		process.once("SIGTERM", () => {
			kill();
			process.exit(0);
		});
	}

	/**
	 * The last snapshot seen, or undefined if Music has not been polled yet.
	 * @returns The cached status.
	 */
	public get last(): MusicStatus | undefined {
		return this.#last;
	}

	/**
	 * Subscribes to status updates, starting the status child if it is not already running.
	 * @param listener Called on every poll.
	 * @returns A function that unsubscribes.
	 */
	public subscribe(listener: Listener): () => void {
		this.#listeners.add(listener);

		// Replay the cached status so a newly-appeared key is not blank until the next tick.
		if (this.#last !== undefined) {
			listener(this.#last);
		}

		this.#start();

		return () => {
			this.#listeners.delete(listener);
			if (this.#listeners.size === 0) {
				this.#stop();
			}
		};
	}

	/**
	 * Waits for the next status line, after a short delay for Music to apply a command.
	 *
	 * Called right after a command so callers can read the result. The loop polls on its own
	 * schedule, so this waits for the next line instead of spawning anything. Resolves
	 * immediately when nothing is subscribed.
	 * @param delayMs How long to wait before listening, letting Music settle.
	 */
	public async refresh(delayMs = 150): Promise<void> {
		if (delayMs > 0) {
			await new Promise((resolve) => setTimeout(resolve, delayMs));
		}

		if (this.#child === undefined) {
			return;
		}

		await new Promise<void>((resolve) => {
			const done = (): void => {
				clearTimeout(timer);
				this.#waiters.delete(done);
				resolve();
			};
			const timer = setTimeout(done, REFRESH_TIMEOUT_MS);
			this.#waiters.add(done);
		});
	}

	/** Starts the status child if it is not already running or pending restart. */
	#start(): void {
		if (this.#child !== undefined || this.#restartTimer !== undefined) {
			return;
		}

		const startedAt = Date.now();
		const child = spawn("/usr/bin/osascript", ["-l", "JavaScript", "-e", STATUS_LOOP_SCRIPT], {
			stdio: ["ignore", "ignore", "pipe"],
		});
		this.#child = child;
		this.#buffer = "";

		// JXA console.log writes to stderr. Chunks may split lines, so buffer the remainder.
		child.stderr?.setEncoding("utf8");
		child.stderr?.on("data", (chunk: string) => {
			this.#buffer += chunk;
			let newline = this.#buffer.indexOf("\n");
			while (newline !== -1) {
				const line = this.#buffer.slice(0, newline).replace(/\r$/, "");
				this.#buffer = this.#buffer.slice(newline + 1);
				this.#onLine(line);
				newline = this.#buffer.indexOf("\n");
			}
		});

		child.on("error", (err) => {
			reportStatusError("Status poller", err.message);
		});

		child.on("exit", (code, signal) => {
			if (this.#child !== child) {
				return;
			}

			this.#child = undefined;
			if (this.#listeners.size === 0) {
				return;
			}

			if (Date.now() - startedAt > HEALTHY_AFTER_MS) {
				this.#backoff = RESTART_MIN_MS;
			}

			streamDeck.logger.warn(
				`Status poller exited (code ${code}, signal ${signal}); restarting in ${this.#backoff}ms`,
			);
			this.#restartTimer = setTimeout(() => {
				this.#restartTimer = undefined;
				if (this.#listeners.size > 0) {
					this.#start();
				}
			}, this.#backoff);
			this.#backoff = Math.min(this.#backoff * 2, RESTART_MAX_MS);
		});
	}

	/** Stops the child and clears the cache. */
	#stop(): void {
		if (this.#restartTimer !== undefined) {
			clearTimeout(this.#restartTimer);
			this.#restartTimer = undefined;
		}

		this.#killChild();
		this.#last = undefined;
		this.#backoff = RESTART_MIN_MS;
		for (const done of [...this.#waiters]) {
			done();
		}
	}

	/** Kills the status child, if any, without triggering a restart. */
	#killChild(): void {
		const child = this.#child;
		this.#child = undefined;
		child?.kill("SIGTERM");
	}

	/**
	 * Handles one line from the child.
	 * @param line A complete stderr line.
	 */
	#onLine(line: string): void {
		if (line === "") {
			return;
		}

		const status = parseStatusLine(line);
		if (status === undefined) {
			// Not a status line: a script error. Log it once.
			reportStatusError("Status poller", line);
			return;
		}

		this.#publish(status);
	}

	/**
	 * Stores a snapshot and fans it out to every subscriber.
	 * @param status The new snapshot.
	 */
	#publish(status: MusicStatus): void {
		this.#last = status;

		const unreadable = [
			status.shuffle === undefined ? "shuffle" : "",
			status.repeat === undefined ? "repeat" : "",
			status.favorited === undefined ? "favorited" : "",
			status.running && status.title === undefined ? "title" : "",
			status.running && status.trackId === "" ? "trackId" : "",
		]
			.filter(Boolean)
			.join(",");

		if (unreadable !== this.#unreadable) {
			this.#unreadable = unreadable;
			streamDeck.logger.info(
				unreadable === ""
					? `Music is reporting every field. Raw: ${getLastRawStatus()}`
					: `Music will not report: ${unreadable}. Raw: ${getLastRawStatus()}`,
			);
		}

		for (const listener of this.#listeners) {
			try {
				listener(status);
			} catch (err) {
				streamDeck.logger.error("Status listener threw", err);
			}
		}

		for (const done of [...this.#waiters]) {
			done();
		}
	}
}

/** The plugin-wide Music poller. */
export const poller = new MusicPoller();
