// HttpExceptionFilter spec — pins the plain-text error protocol: the body is
// ALWAYS a string (the frontend renders `error.response.data.toString()`),
// the status comes from the exception, and each exception shape maps to the
// right message. i18n is wired to the test stub so default messages are real.
import {
  ArgumentsHost,
  BadRequestException,
  HttpException,
} from '@nestjs/common';
import { I18nValidationException } from 'nestjs-i18n';
import { Prisma } from '@prisma/client';
import { HttpExceptionFilter } from './http-exception.filter';
import { setI18n } from '../i18n/translate';

describe('HttpExceptionFilter', () => {
  let filter: HttpExceptionFilter;

  const run = (exception: unknown): { status: number; body: string } => {
    const res = {
      status: jest.fn().mockReturnThis(),
      type: jest.fn().mockReturnThis(),
      send: jest.fn(),
    };
    const host = {
      switchToHttp: () => ({ getResponse: () => res, getRequest: () => ({}) }),
      getArgByIndex: () => ({}),
      getClass: () => Object,
      getHandler: () => () => {},
      getType: () => 'http',
      switchToRpc: () => ({}) as never,
      switchToWs: () => ({}) as never,
      getArgs: () => [] as never,
      toArray: () => [] as never,
    } as unknown as ArgumentsHost;
    filter.catch(exception, host);
    expect(res.status).toHaveBeenCalledTimes(1);
    expect(res.type).toHaveBeenCalledWith('text/plain');
    expect(res.send).toHaveBeenCalledTimes(1);
    return {
      status: res.status.mock.calls[0][0] as number,
      body: res.send.mock.calls[0][0] as string,
    };
  };

  afterAll(() => {
    setI18n(null);
  });

  beforeEach(() => {
    filter = new HttpExceptionFilter();
  });

  describe('I18nValidationException', () => {
    it('flattens constraint messages, walking nested children', () => {
      const ex = new I18nValidationException([
        { constraints: { isNotEmpty: '名称不能为空' } },
        { children: [{ constraints: { isString: 'must be a string' } }] },
        {}, // no constraints, no children — contributes nothing
      ]);
      expect(run(ex)).toEqual({
        status: 400,
        body: '名称不能为空; must be a string',
      });
    });

    it('renders class-validator default texts through validation.<rule> (I18N-03)', () => {
      // the test dictionary is en: the text reads the same, with the property
      expect(
        run(
          new I18nValidationException([
            {
              property: 'account',
              constraints: { isNotEmpty: 'account should not be empty' },
            },
            {
              property: 'kind',
              constraints: {
                isIn: 'kind must be one of the following values: a, b',
              },
            },
            {
              property: 'name',
              constraints: { matches: 'name must not be blank' },
            }, // the DTO's own text
            {
              property: 'id',
              constraints: { isNotEmpty: 'common.id_is_required' },
            }, // a key
          ]),
        ),
      ).toEqual({
        status: 400,
        body: 'account should not be empty; kind must be one of: a, b; name must not be blank; id is required',
      });
    });

    it('falls back to the internal-error message when nothing extracts', () => {
      // default-constructed: errors === undefined → ?? [] arm
      expect(run(new I18nValidationException())).toEqual({
        status: 400,
        body: 'Internal server error',
      });
      // errors present but constraint-less
      expect(run(new I18nValidationException([{ children: [] }]))).toEqual({
        status: 400,
        body: 'Internal server error',
      });
    });
  });

  describe('HttpException', () => {
    it('uses the plain string body as the message', () => {
      expect(run(new HttpException('invalid_origin', 401))).toEqual({
        status: 401,
        body: 'invalid_origin',
      });
    });

    it('joins class-validator message arrays with "; "', () => {
      const ex = new BadRequestException({
        message: ['a is wrong', 'b is wrong'],
      });
      expect(run(ex)).toEqual({ status: 400, body: 'a is wrong; b is wrong' });
    });

    it('uses a string r.message verbatim', () => {
      const ex = new HttpException({ message: 'record not found' }, 404);
      expect(run(ex)).toEqual({ status: 404, body: 'record not found' });
    });

    it('falls back to the internal-error message for object bodies without message', () => {
      expect(run(new HttpException({}, 400))).toEqual({
        status: 400,
        body: 'Internal server error',
      });
    });

    it('falls back when getResponse() is neither string nor object', () => {
      expect(run(new HttpException(123, 400))).toEqual({
        status: 400,
        body: 'Internal server error',
      });
    });
  });

  describe('body-parser errors (MCPR-03)', () => {
    // body-parser's PayloadTooLargeError / SyntaxError reach the filter as
    // plain errors carrying `type` + `status` — they must keep that status.
    const parserError = (type: string, status: number, message: string) =>
      Object.assign(new SyntaxError(message), { type, status });

    it('answers 413 with the localized text for a body over the limit', () => {
      expect(
        run(parserError('entity.too.large', 413, 'request entity too large')),
      ).toEqual({ status: 413, body: 'Request body exceeds the size limit' });
    });

    it('answers 400 for a malformed JSON document', () => {
      expect(
        run(
          parserError(
            'entity.parse.failed',
            400,
            'Unexpected token b in JSON at position 0',
          ),
        ),
      ).toEqual({ status: 400, body: 'Request body is not valid JSON' });
    });

    it('answers 415 for an unsupported charset', () => {
      expect(
        run(parserError('charset.unsupported', 415, 'unsupported charset')),
      ).toEqual({ status: 415, body: 'Unsupported request Content-Type' });
    });

    it('does not treat an arbitrary object with a status as a parser error', () => {
      expect(run({ type: 'entity.faked', status: 500 })).toEqual({
        status: 500,
        body: 'Internal server error',
      });
      expect(run({ type: 'other', status: 400 })).toEqual({
        status: 500,
        body: 'Internal server error',
      });
    });
  });

  describe('Prisma validation errors (FUZZ-02)', () => {
    it('answers 400 with a generic text — the query text stays in the log', () => {
      // what `where: { id: 1e20 }` / `{ id: NaN }` raises before reaching the DB
      const ex = new Prisma.PrismaClientValidationError(
        'Invalid `prisma.aiModel.findUnique()` invocation in\n' +
          '/Users/dev/app/src/ai-model/ai-model.service.ts:31:20\nArgument `id`: Invalid format',
        { clientVersion: '6.19.3' },
      );
      const out = run(ex);
      expect(out.status).toBe(400);
      expect(out.body).toBe('Invalid request');
      expect(out.body).not.toContain('/Users/dev');
    });

    it('leaves a known Prisma request error (a real DB answer) as a 500', () => {
      const ex = new Prisma.PrismaClientKnownRequestError('Unique constraint', {
        code: 'P2002',
        clientVersion: '6.19.3',
      });
      expect(run(ex)).toEqual({ status: 500, body: 'Internal server error' });
    });
  });

  describe('unknown exceptions', () => {
    it('answers 500 with the generic message — the raw text goes to the log only', () => {
      // SEC-11: a Prisma error names the source file, the query and the host;
      // the body is rendered to the caller verbatim, in development too.
      expect(run(new Error('boom'))).toEqual({
        status: 500,
        body: 'Internal server error',
      });
    });

    it('is generic in production as well: driver and Prisma errors carry hosts, paths and query details', () => {
      const previous = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      try {
        const out = run(
          new Error("Can't reach database server at db.internal:5432"),
        );
        expect(out.status).toBe(500);
        expect(out.body).toBe('Internal server error'); // generic + localized
        expect(out.body).not.toContain('db.internal');
      } finally {
        if (previous === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = previous;
      }
    });

    it('does not write again once the response headers are already sent (streaming routes)', () => {
      // An SSE handler that throws after the stream opened leaves headersSent;
      // a second status()/send() would be a write-after-end error.
      const res = {
        status: jest.fn().mockReturnThis(),
        type: jest.fn().mockReturnThis(),
        send: jest.fn(),
        headersSent: true,
      };
      const host = {
        switchToHttp: () => ({
          getResponse: () => res,
          getRequest: () => ({}),
        }),
        getArgByIndex: () => ({}),
        getClass: () => Object,
        getHandler: () => () => {},
        getType: () => 'http',
        switchToRpc: () => ({}) as never,
        switchToWs: () => ({}) as never,
        getArgs: () => [] as never,
        toArray: () => [] as never,
      } as unknown as ArgumentsHost;

      expect(() => filter.catch(new Error('boom'), host)).not.toThrow();
      expect(res.status).not.toHaveBeenCalled();
      expect(res.send).not.toHaveBeenCalled();
    });

    it('falls back to the internal-error message for non-Error throws', () => {
      expect(run('just a string')).toEqual({
        status: 500,
        body: 'Internal server error',
      });
      expect(run(null)).toEqual({
        status: 500,
        body: 'Internal server error',
      });
    });
  });
});
