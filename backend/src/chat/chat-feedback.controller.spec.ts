// ChatFeedbackController spec — the `:rid` segment guard (a non-numeric or
// non-positive id is a 400 before the service is touched; `+rid` used to hand
// Prisma NaN) and the three delegations (GET view / POST submit / DELETE
// remove). The workspace scoping itself lives in ChatFeedbackService's spec.
import { BadRequestException } from '@nestjs/common';
import { ChatFeedbackController } from './chat-feedback.controller';
import { ChatFeedbackService } from './chat-feedback.service';
import { mockService, type ServiceMock } from '../testing/service-mock';

describe('ChatFeedbackController', () => {
  let feedback: ServiceMock<ChatFeedbackService>;
  let controller: ChatFeedbackController;

  beforeEach(() => {
    feedback = mockService(ChatFeedbackService);
    controller = new ChatFeedbackController(feedback);
  });

  it('view delegates the numeric rid', async () => {
    const view = { up: 1, down: 0, mine: 1 };
    feedback.view.mockResolvedValue(view);
    await expect(controller.view('100')).resolves.toBe(view);
    expect(feedback.view).toHaveBeenCalledWith(100);
  });

  it('submit delegates rid + dto', async () => {
    const dto = { rating: -1 as const, comment: 'wrong number' };
    feedback.submit.mockResolvedValue({ up: 0, down: 1, mine: -1 });
    await controller.submit('100', dto);
    expect(feedback.submit).toHaveBeenCalledWith(100, dto);
  });

  it('remove delegates the numeric rid', async () => {
    feedback.remove.mockResolvedValue({ up: 0, down: 0, mine: 0 });
    await controller.remove('100');
    expect(feedback.remove).toHaveBeenCalledWith(100);
  });

  it.each(['abc', '1.5', '', '0', '-3', '12abc'])(
    'rid %j is a 400 before any service call',
    (rid) => {
      expect(() => controller.view(rid)).toThrow(BadRequestException);
      expect(() => controller.submit(rid, { rating: 1 })).toThrow(
        BadRequestException,
      );
      expect(() => controller.remove(rid)).toThrow(BadRequestException);
      expect(feedback.view).not.toHaveBeenCalled();
      expect(feedback.submit).not.toHaveBeenCalled();
      expect(feedback.remove).not.toHaveBeenCalled();
    },
  );
});
