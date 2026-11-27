import net, { Socket } from "net";
import {
    files,
    fillQueue,
    // decoded,
    genHandshakeRequest, infoHash, initializePiecesDownloaded, openFiles, pieceQueue, piecesDownloaded, requestedBlocks
} from "../index";
import { BLOCK_SIZE, MAX_MESSAGE_SIZE, METADATA_PIECE_SIZE, PROTOCOL_STRING } from "../constants";
import { parseMsg, genInterested, genRequested, genExtendedHandshake, genMetadataRequest } from "./message";
import { Queue } from "./queue";
import * as fs from "node:fs";
import crypto from "crypto";
import { mkdir } from "node:fs/promises";
import * as bencode from "../bencode";

interface IPeer {
    ip: string;
    port: number;
}

interface IQueueElement {
    pieceIndex: number;
    begin: number;
    length: number;
}

interface SocketProperties {
    piecesRequestedFromPeer: IQueueElement[];
    utMetadataId: number | null;
}

interface IFile {
    offset: number;
    size: number;
    name: string;
    file: number;
}

type BlockKey = string;

const socketMap = new Map<Socket, SocketProperties>();

const verifyingPieces = new Set<number>();

let metadata: any = null;
const metadataPieceQueue = new Queue<number>();
let metadataPieces: Buffer[] = [];

function allMetadataPiecesArrived() {
    return metadataPieces.length > 0 && metadataPieces.every((p) => Buffer.isBuffer(p));
}

export async function download(torrent: URL | bencode.decodedOutput, peer: IPeer) {
    if(!torrent){
        throw new Error("No torrent file or magnet link provided.");
    }
    
    if(!(torrent instanceof URL)){
        metadata = torrent.output;
    }

    const socket = new net.Socket();
    const presentPieces: number[] = [];

    socket.on("error", (error) => {
        console.log(error);
    })

    socket.connect(peer.port, peer.ip, () => {
        console.log("Established connection with:", peer.ip);
        socketMap.set(socket, {
            piecesRequestedFromPeer: [],
            utMetadataId: null
        });
        socket.write(genHandshakeRequest());
    })

    socket.on("close", (err) => {
        // console.log(`socket conn closing with peer:`, err, peer);
        socketMap.get(socket)?.piecesRequestedFromPeer.map((b) => pieceQueue.push(b));
        socketMap.delete(socket);
        if (socketMap.size === 0) {
            console.log("Everyone disconnected, closing files.");
            files.map((f) => {
                fs.closeSync(f.file);
            })
        }
    })

    socket.on("end", () => {
        // console.log("Remote peer sent FIN (readable side ended).");
    });

    onWholeMsg(socket, (msg: Buffer) => msgHandler(msg, socket, pieceQueue, presentPieces, requestedBlocks, files, peer));
}

function isHandshake(handshake: Buffer) {
    // console.log("protocolStr: ",msg.toString("utf-8", 1, 1+PROTOCOL_STRING.length) === PROTOCOL_STRING);
    return (
        handshake.length === handshake.readUInt8(0) + 49
        &&
        handshake.toString("utf-8", 1, 1 + PROTOCOL_STRING.length) === PROTOCOL_STRING
    )
}

function onWholeMsg(socket: Socket, callback: (msg: Buffer) => void) {
    let savedBuf = Buffer.alloc(0);
    let handshake = true;

    socket.on("data", (recvBuf) => {
        // console.log("Peer sent:", recvBuf);
        if (!Buffer.isBuffer(recvBuf)) {
            return;
        }

        const msgLen = () => handshake ? savedBuf.readUInt8(0) + 49 : savedBuf.readUInt32BE(0) + 4;

        
        savedBuf = Buffer.concat([savedBuf, recvBuf]);
        
        while (savedBuf.length >= 4 && savedBuf.length >= msgLen()) {
            if (msgLen() > MAX_MESSAGE_SIZE) {
                socket.destroy();
                return;
            }
            callback(savedBuf.subarray(0, msgLen()));
            savedBuf = savedBuf.subarray(msgLen());
            handshake = false;
        }
    })
}

function isExtensionSupported(msg: Buffer): Boolean {
    return (msg[25] & 0x10) !== 0;
}

function msgHandler(msg: Buffer, socket: Socket, pieceQueue: Queue<IQueueElement>, presentPieces: number[], requestedBlocks: Set<BlockKey>, files: IFile[], peer: IPeer) {
    if (isHandshake(msg)) {
        if (!metadata && isExtensionSupported(msg)) {
            console.log("Does support extension, Peer Id:", peer);
            socket.write(genExtendedHandshake());
            console.log("Sent extended handshake.");
        } else if(metadata) {
            // console.log("Doesn't support extension.");
            socket.write(genInterested());
            console.log("Sent Interested to:", socket.remoteAddress);
        }
    } else {
        const m = parseMsg(msg);

        console.log("message:", m);

        if (metadata && m.id === 1) unchokeHandler(pieceQueue, presentPieces, socket, requestedBlocks);
        if (m.id === 5 && Buffer.isBuffer(m.payload)) bitfieldHandler(m.payload, pieceQueue, socket, presentPieces, requestedBlocks);
        if (metadata && m.id === 7 && Buffer.isBuffer(m.payload)) pieceHandler(m.payload, pieceQueue, socket, presentPieces, requestedBlocks, files);
        if (!metadata && m.id === 20 && m.extensionId !== undefined && Buffer.isBuffer(m.payload)) metadataHandler(m.extensionId, m.payload, socket);
    }
}

function requestMetadataPiece(piece: number, extensionId: number, socket: Socket) {
    socket.write(genMetadataRequest(piece, extensionId));

    console.log(`Sent metadata piece request for piece ${piece} to ${socket.remoteAddress}`);
}

async function metadataHandler(extensionId: number, payload: Buffer, socket: Socket) {
    const decodedPayload = bencode.decode(payload);
    console.log("Metadata:", extensionId, decodedPayload, "by:", socket.remoteAddress);

    switch (extensionId) {
        case 0:
            if (metadata) break;

            const peerUtMetadataId = decodedPayload.output.m.ut_metadata;
            const metadataSize = decodedPayload.output.metadata_size;
            if (peerUtMetadataId && metadataSize) {
                const p = socketMap.get(socket);
                console.log("utmetadataid:", p);
                if (p) {
                    p.utMetadataId = peerUtMetadataId;

                    console.log("utmetadataid:", p.utMetadataId);
                }
                const numMetadataPieces = Math.ceil(metadataSize / METADATA_PIECE_SIZE);
                // console.log("total metadata pieces:", numMetadataPieces);
                if (metadataPieceQueue.empty()) {
                    for (let i = 0; i < numMetadataPieces; i++) {
                        metadataPieceQueue.push(i);
                    }
                    metadataPieces = Array(numMetadataPieces).fill(null);
                    const topEl = metadataPieceQueue.pop();
                    if (topEl !== undefined && topEl !== null) {
                        requestMetadataPiece(topEl, peerUtMetadataId, socket);
                    }
                }
            }

            break;
        case 3:
            if (metadata) break;

            const msgType = decodedPayload.output.msg_type;

            if (!msgType) break;

            if (msgType === 1) {
                const piece = decodedPayload.output.piece;
                const bytesRead = decodedPayload.bytesRead;

                console.log(piece, bytesRead, metadataPieces.length);

                if (piece === undefined || bytesRead === undefined || piece >= metadataPieces.length) break;
                // console.log("msgtype-------------",msgType);

                metadataPieces[piece] = payload.subarray(bytesRead);

                if (allMetadataPiecesArrived()) {
                    const infoBuf = Buffer.concat([...metadataPieces]);

                    const decodedInfo = bencode.decode(infoBuf).output;

                    console.log(decodedInfo);

                    const decodedInfoHash = crypto.createHash("sha1").update(infoBuf).digest();

                    console.log(infoHash, decodedInfoHash);

                    metadata = {
                        info: decodedInfo
                    }

                    initializePiecesDownloaded(metadata);
                    await openFiles(metadata);
                    fillQueue(metadata);

                    for (const s of socketMap) {
                        s[0].write(genInterested());
                        console.log("Sent Interested to:", s[0].remoteAddress);
                    }

                    break;
                } else {
                    console.log("Not arrived yet");
                }

                for (const s of socketMap) {
                    if (metadataPieceQueue.empty()) break;

                    const topEl = metadataPieceQueue.pop();


                    const utMetadataId = s[1].utMetadataId;
                    console.log(topEl, metadataPieceQueue.top(), utMetadataId);
                    if (topEl && utMetadataId) {
                        requestMetadataPiece(topEl, utMetadataId, s[0]);
                    }
                }
            }

            break;
        default:
            break
    }
}

function unchokeHandler(pieceQueue: Queue<IQueueElement>, presentPieces: number[], socket: Socket, requestedBlocks: Set<BlockKey>) {
    console.log("Unchoked, present pieces: ", presentPieces);

    requestPiece(pieceQueue, presentPieces, socket, requestedBlocks);
}

function bitfieldHandler(payload: Buffer, pieceQueue: Queue<IQueueElement>, socket: Socket, presentPieces: number[], requestedBlocks: Set<BlockKey>) {
    // const numPieces = metadata.info.pieces.length / 20;

    for (let i = 0; i < payload.length; i++) {
        const byte = payload.readUInt8(i);
        for (
            let j = 0;
            j < 8
            // && ((i * 8) + j) < numPieces
            ;
            j++
        ) {
            const bitVal = byte >> (7 - j) & 1;
            presentPieces.push(bitVal);
        }
    }

    console.log(presentPieces.length);
    console.log(presentPieces);

    // requestPiece(pieceQueue, presentPieces, socket, requestedBlocks);
}

function requestPiece(pieceQueue: Queue<IQueueElement>, presentPieces: number[], socket: Socket, requestedBlocks: Set<BlockKey>) {
    let i = presentPieces.length;
    while (!pieceQueue.empty() && requestedBlocks.size < 5) {
        const toRequest = pieceQueue.pop();
        if (!toRequest) {
            return;
        }
        if (presentPieces[toRequest.pieceIndex] !== 0) {
            const requestPiece = genRequested(toRequest);
            // inFlightStatus.pieceInFlight = toRequest;
            const blockKey = `${toRequest.pieceIndex}:${toRequest.begin}`;

            if (!requestedBlocks.has(blockKey)) {
                requestedBlocks.add(blockKey);
                socket.write(requestPiece);
                console.log("Sent request for piece:", toRequest.pieceIndex);
            }
        } else {
            pieceQueue.push(toRequest);
            i--;
        }
    }
}

function pieceHandler(payload: Buffer, pieceQueue: Queue<IQueueElement>, socket: Socket, presentPieces: number[], requestedBlocks: Set<BlockKey>, files: IFile[]) {
    const pieceIndex = payload.readUInt32BE(0);
    const begin = payload.readUInt32BE(4);
    let block = payload.subarray(8);
    const totalLength = files.reduce((sum, file) => sum + file.size, 0);
    const numPieces = (metadata.info.pieces.length / 20);
    const pieceLen = metadata.info["piece length"];

    console.log("Block arrived:", pieceIndex, begin, block);
    // inFlightStatus.pieceInFlight = null;

    const blockKey = `${pieceIndex}:${begin}`;

    if (requestedBlocks.has(blockKey)) {
        requestedBlocks.delete(blockKey);

        const fileOffset = metadata.info["piece length"] * pieceIndex + begin;
        let currentOffset = fileOffset;

        for (let i = 0; i < files.length && block.length > 0; i++) {
            if (currentOffset >= files[i].offset && currentOffset < files[i].offset + files[i].size) {
                const insideFileOffset = currentOffset - files[i].offset;
                const bytesTowrite = Math.min(block.length, files[i].size - insideFileOffset);
                fs.write(files[i].file, block, 0, bytesTowrite, insideFileOffset, (err) => {
                    if (err) {
                        console.error(err);
                        return;
                    }

                    piecesDownloaded[pieceIndex].blocks[begin / BLOCK_SIZE] = true;

                    console.log("Here", pieceIndex, piecesDownloaded[pieceIndex].verified);

                    const remaining = totalLength - pieceIndex * pieceLen;
                    const expectedBlocks = Math.ceil(
                        Math.min(pieceLen, remaining) / BLOCK_SIZE
                    );

                    // console.log({ remaining, expectedBlocks });

                    function allBlockArrived() {
                        if (pieceIndex < (numPieces - 1)) {
                            return piecesDownloaded[pieceIndex].blocks.every((i) => i);
                        }
                        const filledBlocks = Math.ceil((totalLength - pieceIndex * pieceLen) / BLOCK_SIZE);
                        let res = true;
                        for (let i = 0; i < filledBlocks; i++) {
                            if (piecesDownloaded[pieceIndex].blocks[i] !== true) {
                                res = false;
                            }
                        }
                        return res;
                    }

                    if (
                        !piecesDownloaded[pieceIndex].verified && !verifyingPieces.has(pieceIndex)
                    ) {
                        if (!allBlockArrived()) return;
                        console.log("Here veryfying:", pieceIndex);
                        verifyingPieces.add(pieceIndex);
                        verifyPiece(pieceIndex, files);
                    }
                });

                block = block.subarray(bytesTowrite);
                currentOffset += bytesTowrite;
            }
        }

        requestPiece(pieceQueue, presentPieces, socket, requestedBlocks);
    }

    // if(!inFlightStatus.pieceInFlight){
    //     console.log("No piece in flight...");
    //     socket.end();
    // }

    // if (requestedBlocks.size === 0) {
    //     console.log("No piece in flight...");
    //     socket.end();
    // }
}

export function verifyPiece(pieceIndex: number, files: IFile[]) {
    const pieceLen = metadata.info["piece length"];
    const byteOffset = pieceIndex * pieceLen;
    let pieceStart = byteOffset;
    const pieceEnd = byteOffset + pieceLen;
    const numBlocks = pieceLen / BLOCK_SIZE;
    const totalLength = files.reduce((sum, file) => sum + file.size, 0);

    const expectedLength = Math.min(
        pieceLen,
        totalLength - (pieceIndex * pieceLen)
    );

    let bytesCopied = 0;
    let actualBytesRead = 0;

    let pieceBuffer = Buffer.alloc(expectedLength);

    for (let i = 0; i < files.length; i++) {
        const fileStart = files[i].offset;
        const fileEnd = fileStart + files[i].size;

        if (fileStart <= pieceStart && fileEnd > pieceStart) {
            while (pieceStart < fileEnd && pieceStart < pieceEnd) {
                const toCopyLen = Math.min(fileEnd - pieceStart, BLOCK_SIZE - bytesCopied);
                const buf = Buffer.alloc(toCopyLen);
                const bufferOffset = pieceStart - byteOffset;

                // console.log("Here1:", toCopyLen, BLOCK_SIZE);
                // console.log("Here", files[i].name, files[i].size, fileStart, bytesCopied, toCopyLen, pieceStart - fileStart, fileEnd);

                fs.read(files[i].file, buf, 0, toCopyLen, pieceStart - fileStart, (err, bytesRead) => {
                    if (err) {
                        console.error(err);
                        return;
                    }

                    buf.copy(pieceBuffer, bufferOffset);
                    actualBytesRead += bytesRead;

                    if (actualBytesRead === expectedLength) {
                        console.log(pieceBuffer.length);

                        const pieceHash = crypto.createHash("sha1").update(pieceBuffer).digest();
                        const ogPieceHash = Buffer.from(metadata.info.pieces.slice(pieceIndex * 20, pieceIndex * 20 + 20));

                        console.log(pieceHash, ogPieceHash);

                        if (pieceHash.equals(ogPieceHash)) {
                            piecesDownloaded[pieceIndex].verified = true;
                            console.log(`Piece ${pieceIndex} verified.`);
                            verifyingPieces.delete(pieceIndex);

                            const isDone = piecesDownloaded.every((p) => p.verified);

                            if (isDone) {
                                console.log("All pieces arrived and verified, all socket conn ending...");
                                // socketMap.keys().map((k) => k.end());

                                for (const s of socketMap.keys()) {
                                    s.end();
                                }
                            }
                            return;
                        }

                        piecesDownloaded[pieceIndex].blocks.fill(false);

                        for (let i = 0; i < numBlocks; i++) {
                            pieceQueue.push({
                                pieceIndex: pieceIndex,
                                begin: i * BLOCK_SIZE,
                                length: BLOCK_SIZE,
                            })
                        }
                        verifyingPieces.delete(pieceIndex);
                        console.log(`Piece ${pieceIndex} didn't verify, putting back to queue.`);
                    }
                });

                bytesCopied += toCopyLen;
                pieceStart += toCopyLen;

                if (bytesCopied >= BLOCK_SIZE) {
                    bytesCopied = 0;
                }
            }
        }
    }
}


