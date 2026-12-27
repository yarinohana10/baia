import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Inject,
  NotFoundException,
  Optional,
  Param,
  Post,
  Req,
  ServiceUnavailableException,
  UseGuards,
  UseInterceptors,
  UsePipes,
} from '@nestjs/common';
import { NoFilesInterceptor } from '@nestjs/platform-express';
import type { Request } from 'express';
import { getOptionalUser } from '../common/session';
import { RateLimit, RateLimitGuard } from '../common/rate-limit.guard';
import { strictValidationPipe } from '../common/validation';
import { extractOrderToken } from '../orders/order-access';
import { AuthGuard, Roles } from '../auth/auth.guard';
import { ChargeDto, PayDto } from './dto/charge.dto';
import { PaymentService } from './payment.service';
import { PaymentsEnabledGuard } from './payments-enabled';
import { PAYMENT_WEBHOOK_VERIFIER, type WebhookVerifier } from './webhook/webhook-verifier';

@Controller('payment')
@UseGuards(RateLimitGuard)
export class PaymentController {
  constructor(
    private readonly payments: PaymentService,
    @Optional() @Inject(PAYMENT_WEBHOOK_VERIFIER) private readonly webhookVerifier: WebhookVerifier | null,
  ) {}

  /** Payments flag, provider name and test mode for the storefront. Always reachable (it is how the page learns payments are off); holds no secrets. */
  @Get('config')
  @RateLimit({ limit: 60, windowMs: 60_000 })
  config() {
    return this.payments.config();
  }

  @Post('charge')
  @UseGuards(PaymentsEnabledGuard)
  @HttpCode(200)
  @UsePipes(strictValidationPipe)
  @RateLimit({ limit: 10, windowMs: 60_000 })
  @Header('Cache-Control', 'no-store')
  async charge(@Req() req: Request, @Body() body: ChargeDto) {
    const user = await getOptionalUser(req);
    const token = extractOrderToken(req, body.orderId);
    const { orderId, ...details } = body;
    return this.payments.charge(orderId, { user, token }, req.ip, details);
  }

  /** Provider webhook — see webhook/webhook-verifier.ts for the design. */
  @Post('webhook')
  @UseGuards(PaymentsEnabledGuard)
  @HttpCode(200)
  @RateLimit({ limit: 120, windowMs: 60_000 })
  async webhook(@Req() req: Request & { rawBody?: Buffer }) {
    if (!this.webhookVerifier) throw new NotFoundException();
    const event = req.rawBody ? this.webhookVerifier.verify(req.rawBody, req.headers) : null;
    if (!event) throw new BadRequestException('Invalid webhook');
    await this.payments.applyWebhookEvent(event);
    // Always 200 for authentic events so the provider does not retry forever.
    return { received: true };
  }
}

/**
 * Grow's payment notice (notifyUrl of every payment link). Not behind the
 * payments flag: once a link exists, real money may arrive and must be
 * recorded. Authenticity is checked in PaymentService.handleGrowNotice.
 * Grow resends until the transaction is approved, so a 503 here (Make
 * unreachable) simply makes it try again.
 */
@Controller('payment/grow')
@UseGuards(RateLimitGuard)
export class GrowNotifyController {
  constructor(private readonly payments: PaymentService) {}

  @Post('notify')
  @HttpCode(200)
  @RateLimit({ limit: 120, windowMs: 60_000 })
  // Grow may post multipart form data; urlencoded and JSON bodies are parsed by the app already.
  @UseInterceptors(NoFilesInterceptor())
  async notify(@Body() body: unknown) {
    const result = await this.payments.handleGrowNotice(body);
    if (result.retry) throw new ServiceUnavailableException('Try again later');
    return { received: true };
  }
}

/**
 * `POST /orders/:id/pay`: same as `/payment/charge`, but under the order's
 * path, so a guest's httpOnly order cookie (Path=/v1/orders/:id) is sent.
 * This lets a guest who refreshed the confirmation page finish paying.
 */
@Controller('orders')
@UseGuards(PaymentsEnabledGuard, RateLimitGuard)
export class OrderPaymentController {
  constructor(private readonly payments: PaymentService) {}

  @Post(':id/pay')
  @HttpCode(200)
  @UsePipes(strictValidationPipe)
  @RateLimit({ limit: 10, windowMs: 60_000 })
  @Header('Cache-Control', 'no-store')
  async pay(@Req() req: Request, @Param('id') id: string, @Body() body: PayDto) {
    const user = await getOptionalUser(req);
    const token = extractOrderToken(req, id);
    return this.payments.charge(id, { user, token }, req.ip, body ?? {});
  }
}

/** Admin order panel: how the order was paid and every provider attempt. */
@Controller('admin/orders')
@UseGuards(AuthGuard)
@Roles('ADMIN')
export class AdminOrderPaymentsController {
  constructor(private readonly payments: PaymentService) {}

  @Get(':id/payments')
  @Header('Cache-Control', 'no-store')
  list(@Param('id') id: string) {
    return this.payments.paymentsForAdmin(id);
  }
}
