import type { Config } from '@koush/werift-src/packages/rtp/src/srtp/session';
import { SrtcpSession } from '@koush/werift-src/packages/rtp/src/srtp/srtcp';
import { Deferred } from '@scrypted/common/src/deferred';
import { ResponseMediaStreamOptions } from '@scrypted/sdk';
import dgram from 'dgram';
import { PrepareStreamRequest, StartStreamRequest } from '../../hap';

export interface CameraStreamingSession {
    readonly killed: boolean;
    kill: () => void;
    killPromise: Promise<void>;
    prepareRequest: PrepareStreamRequest;
    startRequest: StartStreamRequest;
    videossrc: number;
    audiossrc: number;
    aconfig: Config;
    vconfig: Config;
    videoReturn: dgram.Socket;
    audioReturn: dgram.Socket;
    firstVideoRtcp?: Promise<void>;
    videoReturnRtcpReady?: Promise<void>;
    onVideoRtcp?: (packet: Buffer) => void;
    tryReconfigureBitrate?: (reason: string, bitrate: number) => void;
    mediaStreamOptions?: ResponseMediaStreamOptions;
}

// The controller can send its first report as soon as PREPARE returns the
// ports. Keep listening for feedback, but start the timeout only at START.
export function listenForVideoRtcp(session: CameraStreamingSession) {
    const first = new Deferred<void>();
    let rtcp: SrtcpSession;
    const receive = (data: Buffer) => {
        if (session.killed || data.length < 12 || data[0] >> 6 !== 2 || data[1] < 192 || data[1] > 223)
            return;
        let packet: Buffer;
        try {
            rtcp ??= new SrtcpSession(session.vconfig);
            packet = rtcp.decrypt(data);
        }
        catch {
            return;
        }
        if (!first.finished)
            first.resolve();
        session.onVideoRtcp?.(packet);
    };
    session.videoReturn.on('message', receive);
    session.killPromise.then(() => {
        session.videoReturn.removeListener('message', receive);
        first.resolve();
    });
    return first.promise;
}

// this is a workaround for a bug seen in:
// ios 15.5 beta 1
// ios 15.5 beta 2
// ios 15.5 beta 4 (3 seemed fine)
// macos 12.3 beta 1

// bug seems resolved:
// macos 12.4

// bug is still present:
// ios 15.5 RC
export async function waitForFirstVideoRtcp(console: Console, session: CameraStreamingSession) {
    if (!session.videoReturnRtcpReady)
        return;
    console.log('Waiting for video RTCP packet before sending video.');
    await session.videoReturnRtcpReady;
}
