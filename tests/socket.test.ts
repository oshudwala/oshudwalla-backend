import { createServer } from 'http';
import { initSocket } from '../src/config/socket';
import { generateAccessToken } from '../src/utils/jwt.util';
import { assertAccountActive } from '../src/utils/accountStatus';

jest.mock('../src/utils/accountStatus', () => ({ assertAccountActive: jest.fn() }));

const io = initSocket(createServer());
afterAll(async () => { await io.close(); });

async function connect(token?: string) {
    const socket: any = {
        handshake: { auth: { token, userId: 'other', role: 'SUPER_ADMIN' } },
        data: {}, join: jest.fn(), once: jest.fn(), on: jest.fn(),
    };
    const next = jest.fn();
    const namespace = io.of('/');
    await (namespace as any)._fns[0](socket, next);
    if (!next.mock.calls[0][0]) {
        (namespace.listeners('connection')[0] as any)(socket);
        socket.once.mock.calls[0]?.[1]();
    }
    return { socket, error: next.mock.calls[0][0] };
}
test('guests cannot select rooms or register join handlers', async () => {
    const { socket, error } = await connect();
    expect(error).toBeUndefined();
    expect(socket.join).not.toHaveBeenCalled();
    expect(socket.on).not.toHaveBeenCalled();
});
test('signed identity and current database role determine membership', async () => {
    (assertAccountActive as jest.Mock).mockResolvedValueOnce('PATIENT');
    const { socket } = await connect(generateAccessToken('owner', 'DOCTOR', 'sid'));
    expect(socket.join).toHaveBeenCalledWith(['user:owner', 'role:PATIENT', 'session:sid']);
    expect(socket.on).not.toHaveBeenCalled();
});
test('invalid tokens and inactive users are rejected', async () => {
    expect((await connect('invalid')).error).toBeTruthy();
    (assertAccountActive as jest.Mock).mockRejectedValueOnce(new Error('inactive'));
    expect((await connect(generateAccessToken('owner', 'PATIENT', 'sid'))).error).toBeTruthy();
});
