import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { VideoProviderInterface } from './video-provider.interface';
import { StubVideoProvider } from './stub.provider';
import { CloudflareStreamProvider } from './cloudflare-stream.provider';
import { R2VideoProvider } from './r2.provider';

@Injectable()
export class VideoProviderFactory {
  private readonly logger = new Logger(VideoProviderFactory.name);
  private provider: VideoProviderInterface;

  constructor(
    private configService: ConfigService,
    private stubProvider: StubVideoProvider,
    private cloudflareProvider: CloudflareStreamProvider,
    private r2Provider: R2VideoProvider,
  ) {
    const providerName = this.configService.get<string>('VIDEO_PROVIDER', 'cloudflare_stream');
    this.provider = this.resolveProvider(providerName);
    this.logger.log(`Video provider: ${this.provider.providerName}`);
  }

  /**
   * The configured provider, or — when a stored video's providerName is
   * passed — the provider that video was uploaded to, so switching
   * VIDEO_PROVIDER does not break existing videos.
   */
  getProvider(name?: string): VideoProviderInterface {
    return name ? this.resolveProvider(name) : this.provider;
  }

  /** Where new uploads go: 'r2' (plain files in the bucket) or 'cloudflare_stream'. */
  uploadProviderName(): 'r2' | 'cloudflare_stream' {
    return this.provider.providerName === 'r2' ? 'r2' : 'cloudflare_stream';
  }

  /** Cloudflare Stream uploads (used when VIDEO_PROVIDER=cloudflare_stream). */
  getStreamProvider(): CloudflareStreamProvider {
    return this.cloudflareProvider;
  }

  private resolveProvider(name: string): VideoProviderInterface {
    switch (name.toLowerCase()) {
      case 'r2':
        return this.r2Provider;
      case 'cloudflare_stream':
        return this.cloudflareProvider;
      case 'stub':
      default:
        if (process.env.NODE_ENV === 'production' && name === 'stub') {
          this.logger.error(
            '🚨 CRITICAL: StubVideoProvider is active in production! ' +
            'Set VIDEO_PROVIDER to a real DRM-capable provider immediately.',
          );
        }
        return this.stubProvider;
    }
  }
}
