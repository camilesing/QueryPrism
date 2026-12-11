import { BadRequestException } from '@nestjs/common';
import { StyleThemeController } from './style-theme.controller';
import { StyleThemeService } from './style-theme.service';

describe('StyleThemeController', () => {
  const outcome = {
    name: 'n',
    theme: {},
    warnings: [],
    resolved_styles: {},
    skills: [],
  };
  const saved = {
    id: 1,
    oid: 3,
    name: 'a',
    theme: {},
    prompt: null,
    skills: null,
    createBy: 7,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
  const service = {
    generate: jest.fn().mockResolvedValue(outcome),
    resolve: jest.fn().mockReturnValue(outcome),
    list: jest.fn().mockResolvedValue([saved]),
    create: jest.fn().mockResolvedValue(saved),
    update: jest.fn().mockResolvedValue(saved),
    remove: jest.fn().mockResolvedValue({ success: true }),
  } as unknown as StyleThemeService;
  const ctl = new StyleThemeController(service);

  it('generate forwards the instruction + base theme and the model id', async () => {
    const out = await ctl.generate({
      instruction: 'blue',
      base_theme: { colors: {} },
      model_id: 4,
    });
    expect(out).toBe(outcome);
    expect(service.generate).toHaveBeenCalledWith(
      { instruction: 'blue', baseTheme: { colors: {} } },
      4,
    );
    expect(ctl.resolve({ theme: { colors: {} } })).toBe(outcome);
    expect(service.resolve).toHaveBeenCalledWith({ colors: {} });
  });

  it('schema exposes the token whitelist', () => {
    const paths = (
      ctl.schema() as { properties: Array<{ path: string }> }
    ).properties.map((p) => p.path);
    expect(paths).toContain('colors.background');
    expect(paths).toContain('chart.legendPosition');
  });

  it('list / save / update / remove delegate to the service; a non-integer id is a 400', async () => {
    const list = await ctl.list();
    expect(list[0]).toMatchObject({
      id: 1,
      name: 'a',
      can_write: false,
      skills: [],
    });
    // the double returns the fixed row; what matters is the forwarding
    const res = await ctl.save({
      name: 'a',
      theme: {},
      prompt: 'p',
      skills: ['s'],
    });
    expect(res).toMatchObject({ id: 1 });
    expect(service.create).toHaveBeenCalledWith({
      name: 'a',
      theme: {},
      prompt: 'p',
      skills: ['s'],
    });
    expect(await ctl.update({ id: 1, name: 'b' })).toMatchObject({ id: 1 });
    expect(await ctl.remove('1')).toEqual({ success: true });
    await expect(ctl.remove('abc')).rejects.toBeInstanceOf(BadRequestException);
  });
});
