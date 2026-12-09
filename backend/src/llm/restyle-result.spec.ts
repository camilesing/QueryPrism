import { parseRestyleResult } from './generator.service';
import { normalizeChartStyle } from '../chart/chart-style';

const current = () => ({
  type: 'column' as const,
  title: '月度销量',
  style: normalizeChartStyle({ radius: 8, label: { enabled: true } }, 'column'),
});

describe('parseRestyleResult', () => {
  it('merges the style patch onto the current style and keeps what is not named', () => {
    const out = parseRestyleResult(
      '{"style":{"palette":["#2563eb"],"radius":null,"label":{"fontSize":11}}}',
      current(),
    );
    expect(out).toEqual({
      type: 'column',
      title: '月度销量',
      style: {
        palette: ['#2563EB'],
        label: { enabled: true, fontSize: 11 },
      },
    });
  });

  it('switches the type only inside the family and renames the title on request', () => {
    const line = parseRestyleResult(
      '```json\n{"type":"line","title":"销量趋势","style":{"lineWidth":4}}\n```',
      current(),
    );
    expect(line).toMatchObject({ type: 'line', title: '销量趋势' });
    // radius does not apply to a line → dropped by the merge
    expect(line?.style).toEqual({ label: { enabled: true }, lineWidth: 4 });
    // pie is another family → ignored; an empty title keeps the current one
    const pie = parseRestyleResult('{"type":"pie","title":"  "}', current());
    expect(pie).toBeNull();
  });

  it('restores every default with nulls and clamps out-of-range values', () => {
    const out = parseRestyleResult(
      '{"style":{"radius":null,"label":{"enabled":null},"padding":999}}',
      current(),
    );
    expect(out?.style).toEqual({ padding: 80 });
  });

  it('returns null for an unparseable answer or one that changes nothing', () => {
    expect(parseRestyleResult('no json here', current())).toBeNull();
    expect(parseRestyleResult('[]', current())).toBeNull();
    // a patch that only names unknown keys changes nothing → not a result
    expect(parseRestyleResult('{"style":{}}', current())).toBeNull();
    expect(parseRestyleResult('{"style":{"bogus":1}}', current())).toBeNull();
  });
});
