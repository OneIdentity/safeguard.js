import type { HttpClient } from '../http/types.js';
import type { CertificateAuth } from '../auth/certificate.js';
import { SecretValue } from '../secret.js';
import { ConfigurationError, ApiError } from '../errors.js';
import { SshKeyFormat } from './types.js';
import type { RetrievableAccount, BrokeredAccessRequest, BrokeredAccessResponse } from './types.js';

export interface A2AClientOptions {
  /** Certificate-based auth (A2A always uses client certificates). */
  auth: CertificateAuth;
  /** Custom CA certificate (PEM). */
  ca?: string | Buffer;
  /** Whether to verify TLS. Default: true. */
  verify?: boolean;
  /** API version string (default: 'v4'). */
  apiVersion?: string;
}

/**
 * Application-to-Application client for programmatic credential retrieval.
 * Uses client certificate authentication exclusively.
 *
 * Full parity with PySafeguard and SafeguardDotNet A2A clients.
 */
export class A2AClient {
  readonly #host: string;
  readonly #auth: CertificateAuth;
  readonly #ca: string | Buffer | undefined;
  readonly #verify: boolean;
  readonly #apiVersion: string;
  #httpClient: HttpClient | undefined;

  constructor(host: string, options: A2AClientOptions) {
    if (!host) throw new ConfigurationError('A2AClient requires a host');
    if (!options.auth) throw new ConfigurationError('A2AClient requires a CertificateAuth');
    this.#host = host;
    this.#auth = options.auth;
    this.#ca = options.ca;
    this.#verify = options.verify !== false;
    this.#apiVersion = options.apiVersion ?? 'v4';
  }

  /** The appliance hostname. */
  get host(): string {
    return this.#host;
  }

  /** Custom CA, if set. */
  get ca(): string | Buffer | undefined {
    return this.#ca;
  }

  /** Whether TLS verification is enabled. */
  get verify(): boolean {
    return this.#verify;
  }

  /** The CertificateAuth providing TLS client cert configuration. */
  get auth(): CertificateAuth {
    return this.#auth;
  }

  /**
   * Sets the HttpClient (must be configured with client cert TLS).
   */
  setHttpClient(httpClient: HttpClient): this {
    this.#httpClient = httpClient;
    return this;
  }

  /**
   * Retrieve a password credential via A2A.
   * @param apiKey - The API key for the retrievable account
   */
  async retrievePassword(apiKey: string): Promise<SecretValue> {
    const body = await this.#a2aRequest(apiKey, 'GET', 'Credentials', { type: 'Password' });
    // The appliance returns the credential as a JSON string (e.g. `"secret"`);
    // decode it so callers get the raw value, not a quoted string.
    return new SecretValue(JSON.parse(body) as string);
  }

  /**
   * Retrieve an SSH private key credential via A2A.
   * @param apiKey - The API key for the retrievable account
   * @param format - SSH key format (default: OpenSsh)
   */
  async retrievePrivateKey(apiKey: string, format?: SshKeyFormat): Promise<SecretValue> {
    const keyType = format ?? SshKeyFormat.OpenSsh;
    // The A2ACredentialType enum is Password|PrivateKey|ApiKey|File; there is no
    // "SshKey" value, so an SSH private key is requested as type=PrivateKey with
    // the desired serialization passed via keyFormat.
    const body = await this.#a2aRequest(apiKey, 'GET', 'Credentials', {
      type: 'PrivateKey',
      keyFormat: keyType,
    });
    return new SecretValue(JSON.parse(body) as string);
  }

  /**
   * Retrieve an API key secret credential via A2A.
   * @param apiKey - The API key for the retrievable account
   */
  async retrieveApiKeySecret(apiKey: string): Promise<SecretValue> {
    const body = await this.#a2aRequest(apiKey, 'GET', 'Credentials', { type: 'ApiKey' });
    return new SecretValue(body);
  }

  /**
   * Get the list of retrievable accounts available to this certificate.
   *
   * Retrievable accounts live under the Core service and are authorized by the
   * client certificate alone (no per-account API key). Enumerate every A2A
   * registration bound to the certificate, then collect each registration's
   * retrievable accounts.
   */
  async getRetrievableAccounts(): Promise<RetrievableAccount[]> {
    this.#ensureHttpClient();
    const regResponse = await this.#httpClient!.request({
      url: `https://${this.#host}/service/core/${this.#apiVersion}/A2ARegistrations`,
      method: 'GET',
      headers: {
        Accept: 'application/json',
      },
    });

    if (regResponse.status !== 200) {
      throw ApiError.fromResponse(regResponse.status, regResponse.body);
    }

    const registrations = JSON.parse(regResponse.body) as Array<{ Id: number }>;
    const accounts: RetrievableAccount[] = [];
    for (const reg of registrations) {
      const acctResponse = await this.#httpClient!.request({
        url: `https://${this.#host}/service/core/${this.#apiVersion}/A2ARegistrations/${reg.Id}/RetrievableAccounts`,
        method: 'GET',
        headers: {
          Accept: 'application/json',
        },
      });

      if (acctResponse.status !== 200) {
        throw ApiError.fromResponse(acctResponse.status, acctResponse.body);
      }

      accounts.push(...(JSON.parse(acctResponse.body) as RetrievableAccount[]));
    }

    return accounts;
  }

  /**
   * Set a password on a managed account via A2A.
   * @param apiKey - The API key for the account
   * @param password - The new password value
   */
  async setPassword(apiKey: string, password: string): Promise<void> {
    this.#ensureHttpClient();
    const response = await this.#httpClient!.request({
      url: `https://${this.#host}/service/a2a/${this.#apiVersion}/Credentials/Password`,
      method: 'PUT',
      headers: {
        Authorization: `A2A ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(password),
    });

    if (response.status !== 200 && response.status !== 204) {
      throw ApiError.fromResponse(response.status, response.body);
    }
  }

  /**
   * Set a private key on a managed account via A2A.
   * @param apiKey - The API key for the account
   * @param key - The private key content
   * @param passphrase - Optional passphrase for the key
   * @param format - SSH key format (default: OpenSsh)
   */
  async setPrivateKey(
    apiKey: string,
    key: string,
    passphrase?: string,
    format?: SshKeyFormat,
  ): Promise<void> {
    this.#ensureHttpClient();
    const keyFormat = format ?? SshKeyFormat.OpenSsh;
    // SSH keys are set on the dedicated Credentials/SshKey sub-path (mirroring
    // Credentials/Password), not via a type query param. The body is an
    // AccountSshKey ({ PrivateKey, Passphrase }); it does not accept a KeyFormat
    // property, so the serialization is passed as a query parameter instead.
    const payload: Record<string, string> = { PrivateKey: key };
    if (passphrase) payload['Passphrase'] = passphrase;

    const response = await this.#httpClient!.request({
      url: `https://${this.#host}/service/a2a/${this.#apiVersion}/Credentials/SshKey?keyFormat=${keyFormat}`,
      method: 'PUT',
      headers: {
        Authorization: `A2A ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(payload),
    });

    if (response.status !== 200 && response.status !== 204) {
      throw ApiError.fromResponse(response.status, response.body);
    }
  }

  /**
   * Submit a brokered access request via A2A.
   * @param apiKey - The API key for the access request
   * @param request - The access request details
   */
  async brokerAccessRequest(
    apiKey: string,
    request: BrokeredAccessRequest,
  ): Promise<BrokeredAccessResponse> {
    this.#ensureHttpClient();
    const response = await this.#httpClient!.request({
      url: `https://${this.#host}/service/a2a/${this.#apiVersion}/AccessRequests`,
      method: 'POST',
      headers: {
        Authorization: `A2A ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(request),
    });

    if (response.status !== 200 && response.status !== 201) {
      throw ApiError.fromResponse(response.status, response.body);
    }

    return JSON.parse(response.body) as BrokeredAccessResponse;
  }

  // ─── Private helpers ────────────────────────────────────────────────

  async #a2aRequest(
    apiKey: string,
    method: string,
    endpoint: string,
    queryParams?: Record<string, string>,
  ): Promise<string> {
    this.#ensureHttpClient();
    let url = `https://${this.#host}/service/a2a/${this.#apiVersion}/${endpoint}`;
    if (queryParams) {
      const params = new URLSearchParams(queryParams);
      url += `?${params.toString()}`;
    }

    const response = await this.#httpClient!.request({
      url,
      method,
      headers: {
        Authorization: `A2A ${apiKey}`,
        Accept: 'application/json',
      },
    });

    if (response.status !== 200) {
      throw ApiError.fromResponse(response.status, response.body);
    }

    return response.body;
  }

  #ensureHttpClient(): void {
    if (!this.#httpClient) {
      throw new ConfigurationError(
        'HttpClient not set. Call setHttpClient() with a client configured for mTLS.',
      );
    }
  }
}

export { SshKeyFormat, BrokeredAccessRequestType } from './types.js';
export type { RetrievableAccount, BrokeredAccessRequest, BrokeredAccessResponse } from './types.js';
