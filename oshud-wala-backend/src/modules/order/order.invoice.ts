import { Response } from 'express';
import PDFDocument from 'pdfkit';

export const generateInvoicePdf = (order: any, res: Response) => {
    const doc = new PDFDocument({ margin: 40, size: 'A4' });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="Invoice-${order.orderNumber}.pdf"`);

    doc.pipe(res);

    // --- Header ---
    doc.fillColor('#064e3b').fontSize(22).font('Helvetica-Bold').text('OSHUD WALA', 40, 40);
    doc.fillColor('#047857').fontSize(10).font('Helvetica-Bold').text('HEALTHCARE COMMERCE & PHARMACY NETWORK', 40, 65);
    doc.fillColor('#6b7280').fontSize(9).font('Helvetica').text('Government Licensed Retail & Prescription Delivery', 40, 78);

    const placedRaw = order.placedAt || order.createdAt;
    const formattedDateStr = placedRaw
        ? new Date(placedRaw).toLocaleString('en-IN', {
              day: '2-digit',
              month: 'short',
              year: 'numeric',
              hour: '2-digit',
              minute: '2-digit',
              hour12: true,
              timeZone: 'Asia/Kolkata',
          })
        : '';

    doc.fillColor('#111827').fontSize(16).font('Helvetica-Bold').text('TAX INVOICE / RETAIL BILL', 340, 40, { align: 'right' });
    doc.fillColor('#374151').fontSize(10).font('Helvetica-Bold').text(`Order #: ${order.orderNumber}`, 340, 62, { align: 'right' });
    doc.fillColor('#6b7280').fontSize(9).font('Helvetica').text(`Date: ${formattedDateStr}`, 340, 76, { align: 'right' });
    doc.fillColor('#065f46').fontSize(9).font('Helvetica-Bold').text(`Payment: ${order.paymentMethod || 'COD'} (${order.paymentStatus || 'PAID'})`, 340, 90, { align: 'right' });

    doc.moveTo(40, 110).lineTo(555, 110).strokeColor('#e5e7eb').lineWidth(1).stroke();

    // --- Bill To & Dispensed By Boxes ---
    const topBoxY = 120;
    const pharmacyName = order.pharmacy?.name ? String(order.pharmacy.name).trim() : '';
    const pharmacyAddress = order.pharmacy?.line1
        ? `${order.pharmacy.line1}${order.pharmacy.city ? `, ${order.pharmacy.city}` : ''}`
        : '';
    const pharmacyPhone = order.pharmacy?.phone ? String(order.pharmacy.phone).trim() : '';
    const pharmacyLicense = order.pharmacy?.licenseNumber ? String(order.pharmacy.licenseNumber).trim() : '';
    const pharmacyGstin = order.pharmacy?.gstin ? String(order.pharmacy.gstin).trim() : '';
    const pharmacyCode = order.pharmacy?.pharmacyCode ? String(order.pharmacy.pharmacyCode).trim() : '';

    // Dispensed By (Pharmacy)
    doc.fillColor('#065f46').fontSize(11).font('Helvetica-Bold').text('DISPENSED BY (PHARMACY):', 40, topBoxY);
    doc.fillColor('#111827').fontSize(10).font('Helvetica-Bold').text(pharmacyName, 40, topBoxY + 16);
    doc.fillColor('#4b5563').fontSize(9).font('Helvetica')
        .text(pharmacyAddress, 40, topBoxY + 30)
        .text(`Pharmacy ID: ${pharmacyCode}`, 40, topBoxY + 42)
        .text(`GSTIN: ${pharmacyGstin}`, 40, topBoxY + 54)
        .text(`Drug License: ${pharmacyLicense}`, 40, topBoxY + 66)
        .text(`Contact: ${pharmacyPhone}`, 40, topBoxY + 78);

    // Bill To (Patient)
    const deliv = order.deliveryAddress || {};
    const rxDeliv = (order.prescription?.deliveryAddress as any) || {};
    const patientName = deliv.fullName || rxDeliv.fullName || order.patient?.fullName || '';
    const patientPhone = deliv.phone || rxDeliv.phone || order.patient?.phone || '';
    const line1 = deliv.line1 || deliv.address || rxDeliv.line1 || rxDeliv.address || '';
    const line2 = deliv.line2 || rxDeliv.line2 || '';
    const area = deliv.area || rxDeliv.area || '';
    const landmark = deliv.landmark || rxDeliv.landmark || '';
    const city = deliv.city || rxDeliv.city || '';
    const state = deliv.state || rxDeliv.state || '';
    const pincode = deliv.pincode || rxDeliv.pincode || '';

    const patientAddress = [
        line1,
        line2 && line2.toLowerCase() !== area.toLowerCase() ? line2 : '',
        landmark ? `Near ${landmark}` : '',
    ]
        .filter(Boolean)
        .join(', ');
    const areaBase = [area, city, state].filter(Boolean).join(', ');
    const areaPincode = areaBase && pincode ? `${areaBase} - ${pincode}` : areaBase || pincode || '';

    doc.fillColor('#065f46').fontSize(11).font('Helvetica-Bold').text('PATIENT / BILL TO:', 320, topBoxY);
    doc.fillColor('#111827').fontSize(10).font('Helvetica-Bold').text(patientName, 320, topBoxY + 16);
    doc.fillColor('#4b5563').fontSize(9).font('Helvetica')
        .text(`Phone: ${patientPhone}`, 320, topBoxY + 30)
        .text(patientAddress, 320, topBoxY + 42, { width: 230 })
        .text(areaPincode, 320, topBoxY + 66, { width: 230 });

    doc.moveTo(40, 214).lineTo(555, 214).strokeColor('#e5e7eb').lineWidth(1).stroke();

    // --- Items Table Header ---
    const tableHeaderY = 224;
    doc.rect(40, tableHeaderY, 515, 22).fill('#f0fdf4');
    doc.fillColor('#065f46').fontSize(9).font('Helvetica-Bold')
        .text('SL', 50, tableHeaderY + 6)
        .text('MEDICINE ITEM / FORMULATION', 80, tableHeaderY + 6)
        .text('QTY', 340, tableHeaderY + 6, { width: 40, align: 'center' })
        .text('UNIT MRP (Rs.)', 390, tableHeaderY + 6, { width: 70, align: 'right' })
        .text('TOTAL (Rs.)', 470, tableHeaderY + 6, { width: 75, align: 'right' });

    let currentY = tableHeaderY + 26;
    const items = order.items || [];

    if (items.length === 0) {
        doc.fillColor('#6b7280').fontSize(9).font('Helvetica')
            .text('Prescription Medicines Package', 80, currentY)
            .text('1', 340, currentY, { width: 40, align: 'center' })
            .text(`Rs. ${(order.subtotalPaise / 100).toFixed(2)}`, 390, currentY, { width: 70, align: 'right' })
            .text(`Rs. ${(order.subtotalPaise / 100).toFixed(2)}`, 470, currentY, { width: 75, align: 'right' });
        currentY += 20;
    } else {
        items.forEach((it: any, idx: number) => {
            const name = it.nameSnapshot || it.name || it.product?.name || `Item #${idx + 1}`;
            const qty = Number(it.quantity || it.qty || 1);
            const unitPrice =
                it.price !== undefined && it.price !== null && Number(it.price) > 0
                    ? Number(it.price).toFixed(2)
                    : it.unitPrice !== undefined && it.unitPrice !== null && Number(it.unitPrice) > 0
                    ? Number(it.unitPrice).toFixed(2)
                    : it.unitPricePaise
                    ? (Number(it.unitPricePaise) / 100).toFixed(2)
                    : it.mrpPaise
                    ? (Number(it.mrpPaise) / 100).toFixed(2)
                    : '0.00';

            const lineTotal =
                it.lineTotal !== undefined && it.lineTotal !== null && Number(it.lineTotal) > 0
                    ? Number(it.lineTotal).toFixed(2)
                    : it.lineTotalPaise
                    ? (Number(it.lineTotalPaise) / 100).toFixed(2)
                    : (Number(unitPrice) * qty).toFixed(2);

            doc.fillColor('#4b5563').fontSize(9).font('Helvetica').text(String(idx + 1), 50, currentY);
            doc.fillColor('#111827').font('Helvetica-Bold').text(name, 80, currentY, { width: 250 });
            doc.fillColor('#4b5563').font('Helvetica')
                .text(String(qty), 340, currentY, { width: 40, align: 'center' })
                .text(`Rs. ${unitPrice}`, 390, currentY, { width: 70, align: 'right' })
                .text(`Rs. ${lineTotal}`, 470, currentY, { width: 75, align: 'right' });

            currentY += 18;
            if (currentY > 700) {
                doc.addPage();
                currentY = 40;
            }
        });
    }

    doc.moveTo(40, currentY + 5).lineTo(555, currentY + 5).strokeColor('#e5e7eb').lineWidth(1).stroke();
    currentY += 15;

    // --- Summary & Calculation Section ---
    const summaryX = 330;
    const subtotalRs = (order.subtotalPaise / 100).toFixed(2);
    const discountRs = (order.couponDiscountPaise / 100).toFixed(2);
    const deliveryRs = order.deliveryFeePaise === 0 ? 'FREE' : `Rs. ${(order.deliveryFeePaise / 100).toFixed(2)}`;
    const packagingNum = Number(order.packageFee ?? order.packagingFee ?? 6);
    const packagingRs = `Rs. ${packagingNum.toFixed(2)}`;
    const totalRs = (order.totalPaise / 100).toFixed(2);

    doc.fillColor('#374151').fontSize(9).font('Helvetica')
        .text('Medicines Subtotal:', summaryX, currentY)
        .text(`Rs. ${subtotalRs}`, 470, currentY, { width: 75, align: 'right' });
    currentY += 15;

    if (order.couponDiscountPaise > 0) {
        doc.fillColor('#059669').font('Helvetica-Bold')
            .text('Discount Applied:', summaryX, currentY)
            .text(`-Rs. ${discountRs}`, 470, currentY, { width: 75, align: 'right' });
        currentY += 15;
    }

    const coinDiscountPaise = Number(order.coinDiscountPaise || 0);
    const coinsUsed = Number(order.coinsUsed || coinDiscountPaise || 0);
    if (coinDiscountPaise > 0) {
        doc.fillColor('#059669').font('Helvetica-Bold')
            .text(`Oshud Coins (${coinsUsed} Coins):`, summaryX, currentY)
            .text(`-Rs. ${(coinDiscountPaise / 100).toFixed(2)}`, 470, currentY, { width: 75, align: 'right' });
        currentY += 15;
    }

    doc.fillColor('#374151').font('Helvetica')
        .text('Package Fee:', summaryX, currentY)
        .text(packagingRs, 470, currentY, { width: 75, align: 'right' });
    currentY += 15;

    const subtotalNum = Number(subtotalRs) || 0;
    const defaultPlatformFee =
        subtotalNum <= 0 ? 0 :
        subtotalNum < 999 ? 9 :
        subtotalNum < 1999 ? 12 :
        subtotalNum < 2999 ? 15 :
        subtotalNum < 3999 ? 20 :
        subtotalNum < 5000 ? 25 : 30;
    const platformFeeRs = Number(order.platformFee ?? defaultPlatformFee);

    doc.fillColor('#374151').font('Helvetica')
        .text('Platform Fee:', summaryX, currentY)
        .text(`Rs. ${platformFeeRs.toFixed(2)}`, 470, currentY, { width: 75, align: 'right' });
    currentY += 15;

    doc.fillColor('#374151').font('Helvetica')
        .text('Delivery Charges:', summaryX, currentY)
        .text(deliveryRs, 470, currentY, { width: 75, align: 'right' });
    currentY += 18;

    doc.rect(summaryX - 10, currentY - 4, 235, 24).fill('#064e3b');
    doc.fillColor('#ffffff').fontSize(11).font('Helvetica-Bold')
        .text('NET AMOUNT PAYABLE:', summaryX, currentY + 3)
        .text(`Rs. ${totalRs}`, 450, currentY + 3, { width: 95, align: 'right' });

    currentY += 40;

    // --- Delivery Fee Policy Note ---
    doc.rect(40, currentY, 515, 30).fill('#f8fafc');
    doc.fillColor('#065f46').fontSize(8).font('Helvetica-Bold')
        .text('DELIVERY CHARGE POLICY:', 50, currentY + 6);
    doc.fillColor('#475569').fontSize(8).font('Helvetica')
        .text('Orders with subtotal under Rs. 499 carry a nominal delivery charge of Rs. 30. Orders of Rs. 499 and above receive FREE doorstep delivery.', 50, currentY + 17);

    // --- Footer Notice ---
    doc.fillColor('#9ca3af').fontSize(8).font('Helvetica')
        .text('This is a computer-generated tax invoice. Verified by registered licensed pharmacist under the Drugs and Cosmetics Act.', 40, 770, { align: 'center', width: 515 })
        .text('Oshud Wala Healthcare Network • Fast, Safe, Licensed Medicine Delivery', 40, 782, { align: 'center', width: 515 });

    doc.end();
};
