import { InstanceBase, InstanceStatus, SomeCompanionConfigField } from '@companion-module/base'
import { GetConfigFields, type ModuleConfig, type ModuleSecrets } from './config.js'
import { UpdateVariableDefinitions } from './variables.js'
import { UpdateVariableValues } from './values.js'
import { UpgradeScripts } from './upgrades.js'
import { UpdateActions } from './actions.js'
import { UpdateFeedbacks } from './feedbacks.js'
import { StatusManager } from './status.js'
import { API_CALLS } from './enums.js'
import { Dante12GAM } from './device.js'
import axios, { Axios, AxiosError, AxiosResponse } from 'axios'
import PQueue from 'p-queue'
import { ZodError } from 'zod'
import { SdiControl, SfpControl } from './schemas.js'
import type { InstanceBaseExt, ModuleTypes } from './types.js'

const TIMEOUT = 2000
const API_PATH = '/v2'
const HEADERS = { 'Content-Type': 'application/json' }

export { UpgradeScripts }

export default class AjaDante12GAM extends InstanceBase<ModuleTypes> implements InstanceBaseExt {
	config!: ModuleConfig // Setup in init()
	#client!: Axios
	#controller = new AbortController()
	#queue = new PQueue({ concurrency: 4, interval: 200, intervalCap: 8 })
	#pollTimer: NodeJS.Timeout | undefined
	#device = new Dante12GAM()
	public statusManager: StatusManager = new StatusManager(this)
	constructor(internal: unknown) {
		super(internal)
	}

	public async init(config: ModuleConfig, _isFirstInit: boolean, secrets: ModuleSecrets): Promise<void> {
		this.config = config

		this.updateActions() // export actions
		this.updateFeedbacks() // export feedbacks
		this.updateVariableDefinitions() // export variable definitions
		this.#device.on('updateVariables', () => this.updateVariableDefinitions())
		this.configUpdated(config, secrets).catch(() => {})
	}
	// When module gets deleted
	public async destroy(): Promise<void> {
		this.log('debug', `destroy ${this.id}`)
		if (this.#pollTimer) {
			clearTimeout(this.#pollTimer)
			this.#pollTimer = undefined
		}
		this.#queue.clear()
		this.#controller.abort('Destroying connection')
		this.statusManager.destroy()
	}

	public async configUpdated(config: ModuleConfig, _secrets: ModuleSecrets): Promise<void> {
		const ipRegex = /^(?:(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.){3}(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)$/
		this.#controller.abort('Setting up new client')
		this.#controller = new AbortController()

		this.config = config

		if (this.#pollTimer) {
			clearTimeout(this.#pollTimer)
			this.#pollTimer = undefined
		}
		if (this.config.bonjourHost) {
			const [ip, rawPort] = this.config.bonjourHost.split(':')
			const port = Number(rawPort)
			if (ip.match(ipRegex) && !isNaN(port)) {
				this.config.host = ip
				this.config.port = port
			}
		}
		if (this.config.host) {
			this.setupClient(this.config)
			this.setupPolling()
		} else {
			this.statusManager.updateStatus(InstanceStatus.BadConfig, `No host`)
		}
	}

	private setupClient(config: ModuleConfig): Axios {
		this.#queue.clear()
		if (this.#client) {
			this.#controller.abort('Setting up new client')
			this.#controller = new AbortController()
		}
		return (this.#client = axios.create({
			baseURL: `http://${config.host}:${config.port}${API_PATH}`,
			timeout: TIMEOUT,
			headers: HEADERS,
		}))
	}

	/**
	 * Combine an optional caller supplied signal with the instance's own abort signal, so that a request is aborted
	 * by whichever fires first
	 * @param {AbortSignal} [signal] Optional signal from the caller, eg an action or feedback context signal
	 * @returns {AbortSignal} The instance signal, or a signal that aborts when either signal aborts
	 */
	private combineSignal(signal?: AbortSignal): AbortSignal {
		return signal ? AbortSignal.any([this.#controller.signal, signal]) : this.#controller.signal
	}

	async clientGet(path: API_CALLS, signal?: AbortSignal): Promise<AxiosResponse<any, any> | void> {
		return await this.#queue.add(
			async ({ signal: requestSignal }) => {
				return await this.#client
					.get(path, { signal: requestSignal })
					.then((response) => {
						this.statusManager.updateStatus(InstanceStatus.Ok)
						if (this.config.verbose) {
							this.log('debug', `Response from API call to ${path}:\n${JSON.stringify(response.data)}`)
						}
						return response
					})
					.catch((error) => {
						// Cancelled by teardown, a config change or the caller: not a device fault
						if (!requestSignal?.aborted) this.handleError(error)
					})
			},
			{ signal: this.combineSignal(signal), priority: 1 },
		)
	}

	async clientPut(
		path: API_CALLS.ControlSdi | API_CALLS.ControlSfp,
		data: SdiControl | SfpControl,
		signal?: AbortSignal,
	): Promise<AxiosResponse<any, any> | void> {
		return await this.#queue.add(
			async ({ signal: requestSignal }) => {
				return await this.#client
					.put(path, data, { signal: requestSignal })
					.then((response) => {
						this.statusManager.updateStatus(InstanceStatus.Ok)
						if (this.config.verbose) {
							this.log('debug', `Response from API call to ${path}:\n${JSON.stringify(response.data)}`)
						}
						return response
					})
					.catch((error) => {
						// Cancelled by teardown, a config change or the caller: not a device fault
						if (!requestSignal?.aborted) this.handleError(error)
					})
			},
			{ signal: this.combineSignal(signal), priority: 2 },
		)
	}

	//eslint-disable-next-line
	public handleError(err: any): void {
		if (err instanceof AxiosError) {
			this.statusManager.updateStatus(InstanceStatus.ConnectionFailure, err.code)
			if (this.config.verbose) {
				this.log('error', JSON.stringify(err))
			} else {
				this.log('error', err.code ?? err.message)
			}
		} else if (err instanceof ZodError) {
			this.statusManager.updateStatus(InstanceStatus.UnknownWarning, err.issues[0].message)
			if (this.config.verbose) {
				this.log('warn', JSON.stringify(err))
			} else {
				this.log('warn', err.issues[0].message)
			}
		} else {
			this.statusManager.updateStatus(InstanceStatus.UnknownError)
			this.log('debug', `Unknown error: ${err.toString()}`)
		}
	}

	private setupPolling(): void {
		this.#pollTimer = setTimeout(() => {
			this.pollDevice().catch(() => {})
			this.setupPolling()
		}, this.config.pollInterval)
	}

	/** The endpoints each poll reads, in order, and where each response goes */
	readonly #polls: ReadonlyArray<readonly [API_CALLS, (data: AxiosResponse['data']) => void]> = [
		[API_CALLS.StatusSystem, (data) => (this.#device.systemStatus = data)],
		[API_CALLS.Status, (data) => (this.#device.status = data)],
		[API_CALLS.BuildInfo, (data) => (this.#device.buildInfo = data)],
		[
			API_CALLS.Alarm,
			(data) => {
				this.#device.alarms = data
				if (this.#device.alarms.length > 0) this.log('warn', JSON.stringify(this.#device.alarms))
			},
		],
		[API_CALLS.Config, (data) => (this.#device.systemConfig = data)],
		[API_CALLS.ControlSdi, (data) => (this.#device.sdiControl = data)],
		[API_CALLS.ControlSfp, (data) => (this.#device.sfpControl = data)],
		[API_CALLS.StatusSdi, (data) => (this.#device.sdiStatus = data)],
		[API_CALLS.StatusSfp, (data) => (this.#device.sfpStatus = data)],
		[API_CALLS.StatusDante, (data) => (this.#device.danteStatus = data)],
		[API_CALLS.StatusEnvironment, (data) => (this.#device.environmentStatus = data)],
		[API_CALLS.Discovers, (data) => (this.#device.discovers = data)],
		[API_CALLS.Devices, (data) => (this.#device.netDevices = data)],
	]

	async pollDevice(): Promise<void> {
		if (this.#queue.size >= 20) return
		// configUpdated and destroy abort this controller. A poll they interrupt stops here, rather than reporting its
		// cancelled requests as device errors and sending the rest. Since p-queue 10, the requests destroy clears from the
		// queue reject too, where on 9.x they never settled.
		const { signal } = this.#controller
		for (const [path, apply] of this.#polls) {
			try {
				const response = await this.clientGet(path)
				if (signal.aborted) return
				if (response && response.data) apply(response.data)
			} catch (err) {
				if (signal.aborted) return
				this.handleError(err)
			}
		}
		this.checkAllFeedbacks()
		this.updateVariableValues()
	}

	// Return config fields for web config
	public getConfigFields(): SomeCompanionConfigField[] {
		return GetConfigFields()
	}

	get device(): Dante12GAM {
		return this.#device
	}

	private updateActions(): void {
		UpdateActions(this, this.device)
	}

	private updateFeedbacks(): void {
		UpdateFeedbacks(this)
	}

	private updateVariableDefinitions(): void {
		UpdateVariableDefinitions(this, this.device)
	}

	private updateVariableValues(): void {
		UpdateVariableValues(this, this.device)
	}
}
