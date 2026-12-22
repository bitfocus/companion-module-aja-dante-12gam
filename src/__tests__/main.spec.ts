import { afterEach, describe, expect, it, vi } from 'vitest'
import axios, { AxiosError, CanceledError, type AxiosInstance } from 'axios'
import AjaDante12GAM from '../main.js'
import { API_CALLS } from '../enums.js'
import type { ModuleConfig } from '../config.js'
import type { SdiControl } from '../schemas.js'

const logger = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }))

// Enough of InstanceBase to construct the module without a Companion host, and loggers that record rather than print
vi.mock('@companion-module/base', async (importOriginal) => {
	const actual = await importOriginal<typeof import('@companion-module/base')>()
	class InstanceBase {
		constructor(_internal: unknown) {}
		log(): void {}
		updateStatus(): void {}
		checkAllFeedbacks(): void {}
		setVariableValues(): void {}
	}
	return { ...actual, InstanceBase, createModuleLogger: () => logger }
})

// An hour, so the poll timer never fires during a test: each test calls pollDevice itself
const config: ModuleConfig = { host: '192.0.2.1', port: 80, pollInterval: 3_600_000, verbose: false }

/** Every endpoint a poll reads, in the order it reads them */
const pollOrder = [
	API_CALLS.StatusSystem,
	API_CALLS.Status,
	API_CALLS.BuildInfo,
	API_CALLS.Alarm,
	API_CALLS.Config,
	API_CALLS.ControlSdi,
	API_CALLS.ControlSfp,
	API_CALLS.StatusSdi,
	API_CALLS.StatusSfp,
	API_CALLS.StatusDante,
	API_CALLS.StatusEnvironment,
	API_CALLS.Discovers,
	API_CALLS.Devices,
]

type Request = (path: string, ...rest: unknown[]) => Promise<unknown>

/** A request that never answers, and rejects as axios does once its signal aborts */
async function untilAborted(config?: { signal?: AbortSignal }): Promise<never> {
	return new Promise((_resolve, reject) => {
		const signal = config?.signal
		const cancel = () => reject(new CanceledError())
		if (signal?.aborted) cancel()
		else signal?.addEventListener('abort', cancel, { once: true })
	})
}

const held: Request = async (_path, ...rest) => untilAborted(rest.at(-1) as { signal?: AbortSignal })

/** Fakes only the axios client: clientGet, clientPut, the queue and the teardown are the module's own */
async function connect(get: Request, put: Request = held) {
	vi.spyOn(axios, 'create').mockReturnValue({ get, put } as unknown as AxiosInstance)
	const instance = new AjaDante12GAM({})
	await instance.configUpdated({ ...config }, undefined)
	const handleError = vi.spyOn(instance, 'handleError')
	const checkAllFeedbacks = vi.spyOn(instance, 'checkAllFeedbacks')
	return { instance, handleError, checkAllFeedbacks }
}

const settle = async () => new Promise((resolve) => setImmediate(resolve))

afterEach(() => {
	vi.restoreAllMocks()
	vi.clearAllMocks()
})

describe('polling torn down by a config change or destroy', () => {
	/**
	 * destroy clears the queue before it aborts. On p-queue 9.x a request it cleared never settled, so the poll just
	 * stopped. On 10 it rejects with "The queue was cleared", which the poll used to log as an unknown error, before
	 * sending each remaining endpoint to an aborted controller and logging each of those too.
	 */
	it('stops quietly when destroy clears a poll request waiting in the queue', async () => {
		const get = vi.fn<Request>(held)
		const put = vi.fn<Request>(held)
		const { instance, handleError, checkAllFeedbacks } = await connect(get, put)

		// Fill all four of the queue's slots, so the poll's first request waits
		const actions = Array.from({ length: 4 }, async () =>
			instance.clientPut(API_CALLS.ControlSdi, {} as SdiControl).catch(() => {}),
		)
		const poll = instance.pollDevice()
		await settle()
		expect(put).toHaveBeenCalledTimes(4)
		expect(get).not.toHaveBeenCalled()

		await instance.destroy()
		await poll
		await Promise.all(actions)

		expect(handleError).not.toHaveBeenCalled()
		expect(get).not.toHaveBeenCalled()
		expect(checkAllFeedbacks).not.toHaveBeenCalled()
		// The status manager warns about any status set after it was destroyed
		expect(logger.warn).not.toHaveBeenCalled()
	})

	/**
	 * A config change aborts the request the poll has in flight. That was reported twice as a device fault: axios's
	 * ERR_CANCELED as a connection failure, then the queue's rejection as an unknown error. The poll then sent its
	 * remaining requests to the new host, from a cycle the new config never started.
	 */
	it('stops quietly when a config change aborts its running request', async () => {
		const get = vi.fn<Request>(async () => ({ data: undefined })).mockImplementationOnce(held)
		const { instance, handleError, checkAllFeedbacks } = await connect(get)

		const poll = instance.pollDevice()
		await settle()
		expect(get).toHaveBeenCalledTimes(1)

		await instance.configUpdated({ ...config }, undefined)
		await poll
		await settle()

		expect(handleError).not.toHaveBeenCalled()
		expect(get).toHaveBeenCalledTimes(1)
		expect(checkAllFeedbacks).not.toHaveBeenCalled()
		await instance.destroy()
	})

	it('does not report an action its caller cancelled as a device fault', async () => {
		const { instance, handleError } = await connect(held)
		const controller = new AbortController()

		const action = instance.clientPut(API_CALLS.ControlSdi, {} as SdiControl, controller.signal)
		await settle()
		controller.abort('Cancelled')

		await expect(action).rejects.toBe('Cancelled')
		await settle()
		expect(handleError).not.toHaveBeenCalled()
		await instance.destroy()
	})
})

describe('polling a device that is not answering', () => {
	it('reports each failure and still reads every endpoint, in order', async () => {
		const get = vi.fn<Request>(async () => {
			throw new AxiosError('connect ECONNREFUSED 192.0.2.1:80', 'ECONNREFUSED')
		})
		const { instance, handleError, checkAllFeedbacks } = await connect(get)

		await instance.pollDevice()

		expect(get.mock.calls.map(([path]) => path)).toEqual(pollOrder)
		expect(handleError).toHaveBeenCalledTimes(pollOrder.length)
		for (const [err] of handleError.mock.calls) expect(err).toMatchObject({ code: 'ECONNREFUSED' })
		expect(checkAllFeedbacks).toHaveBeenCalledTimes(1)
		await instance.destroy()
	})
})
