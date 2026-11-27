import * as bencode from "../bencode";

export function genInterested() {
    const buf = Buffer.alloc(5);
    buf.writeUInt32BE(1);
    buf.writeUInt8(2, 4);
    return buf;
}

interface IBlock {
    pieceIndex: number;
    begin: number;
    length: number;
}

export function genMetadataRequest(piece: number, extensionId: number){
    const payload = {
        msg_type: 0,
        piece: piece
    }
    const encodedPayload = bencode.encode(payload);

    const buf = Buffer.alloc(6);
    buf.writeUInt32BE(2 + encodedPayload.length);
    buf.writeUInt8(20, 4);
    buf.writeUInt8(extensionId, 5);

    const res = Buffer.concat([buf, encodedPayload]);
    return res;
}

export function genRequested(block: IBlock) {
    const buf = Buffer.alloc(17);
    buf.writeUInt32BE(13);
    buf.writeUInt8(6, 4);
    buf.writeUInt32BE(block.pieceIndex, 5);
    buf.writeUInt32BE(block.begin, 9);
    buf.writeUInt32BE(block.length, 13);
    return buf;
}

export function genExtendedHandshake(){
    const messagePayload = {
        m: {
            ut_metadata: 3
        }
    };
    const encodedMsgPayload = bencode.encode(messagePayload);

    const buf = Buffer.alloc(6);
    buf.writeUInt32BE(2 + encodedMsgPayload.length);
    buf.writeUInt8(20, 4); //message Id
    buf.writeUInt8(0, 1); //extension Id

    const res = Buffer.concat([buf, encodedMsgPayload]);
    return res;
}

interface IPayload {
    index: number;
    begin: number;
    length?: number;
    block?: number;
}

export function parseMsg(msg: Buffer) {
    const id = msg.length > 4 ? msg.readUInt8(4) : null;

    if(id === 20){
        let extensionId = msg.readUInt8(5);
        let payload = msg.length > 6 ? msg.subarray(6) : null;

        return {
            size: msg.readUInt32BE(0),
            id,
            extensionId,
            payload
        }
    }

    let payload: (IPayload | Buffer | null) = msg.length > 5 ? msg.subarray(5) : null;

    // if (id === 6 || id === 7 || id === 8) {
    //     payload = {
    //         index: msg.readUInt32BE(5),
    //         begin: msg.readUInt32BE(9),
    //     }
    //     payload[id === 7 ? "block" : "length"] = msg.readUInt32BE(13);
    // }

    return {
        size: msg.readUInt32BE(0),
        id,
        payload
    }
}